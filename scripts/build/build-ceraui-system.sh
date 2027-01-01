#!/bin/bash
set -e

echo "🏗️  Building CeraUI System Distribution (OPTIMIZED)..."

# Load shared build functions
source "$(dirname "$0")/shared-build-functions.sh"

# Configuration
PRODUCT_NAME="ceraui"
VERSION=${BUILD_VERSION:-$(git describe --tags --abbrev=0 2>/dev/null | sed 's/v//' || echo "1.0.0")}
COMMIT=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
BUILD_DATE=$(date -u +"%Y%m%d_%H%M%S")

# Architecture detection/configuration
# Can be overridden with BUILD_ARCH environment variable
if [ -n "$BUILD_ARCH" ]; then
    ARCHITECTURE="$BUILD_ARCH"
else
    # Auto-detect architecture
    case "$(uname -m)" in
        x86_64) ARCHITECTURE="amd64" ;;
        aarch64) ARCHITECTURE="arm64" ;;
        *)
            echo "⚠️  Unsupported architecture: $(uname -m)"
            echo "Supported architectures: amd64 (x86_64), arm64 (aarch64)"
            exit 1
            ;;
    esac
fi

ARCHIVE_NAME="${PRODUCT_NAME}-v${VERSION}-${COMMIT}-${ARCHITECTURE}-${BUILD_DATE}"

# Clean previous builds
rm -rf dist/compressed
mkdir -p dist/compressed

echo "📦 Building full CeraUI system for $ARCHITECTURE architecture..."
echo "🏛️  Architecture: $ARCHITECTURE"
echo "📦 Archive name: $ARCHIVE_NAME"

# Show cache status for transparency
echo
cache_status
echo

# Use smart build instead of full rebuild
BUILD_ARCH=$ARCHITECTURE smart_build

# Measure build time saved
if [ -f ".build-cache/frontend/hash.txt" ] || [ -f ".build-cache/backend/$ARCHITECTURE/hash.txt" ]; then
    echo "⚡ Build optimization: Reused cached artifacts (significant time saved!)"
fi

# Create temporary directory for packaging
TEMP_DIR="dist/compressed/temp_${ARCHIVE_NAME}"
mkdir -p "$TEMP_DIR"

echo "📂 Preparing distribution files..."

cp -r dist/ceralive dist/public "$TEMP_DIR/"
bash "$BUILD_REPO_ROOT/scripts/build/copy-deployment.sh" "$TEMP_DIR"
bash "$BUILD_REPO_ROOT/scripts/build/stage-carriers.sh" "$TEMP_DIR"

# The build identity the bundle names on its socket, installed beside the backend.
assert_bundle_build_id "$TEMP_DIR/public"
printf '%s\n' "$CERAUI_BUILD_ID" > "$TEMP_DIR/build-id"

# Create installation script
cat > "$TEMP_DIR/install.sh" << 'EOF'
#!/bin/bash
set -e

echo "🚀 Installing CeraUI System..."
echo "This will install CeraUI to replace ceralive or deploy on custom development devices."

# DESTDIR installs into a staging root (an image build, a test) instead of this
# system: no root check and no service reloads there.
DESTDIR="${DESTDIR:-}"

# Check if running as root
if [[ -z "$DESTDIR" && $EUID -ne 0 ]]; then
   echo "❌ This script must be run as root (use sudo)"
   exit 1
fi

mkdir -p "$DESTDIR/usr/local/bin" "$DESTDIR/etc/systemd/system" \
    "$DESTDIR/etc/udev/rules.d" "$DESTDIR/opt/ceralive"

# Install binary
echo "📦 Installing CERALIVE binary..."
cp ceralive "$DESTDIR/usr/local/bin/ceralive"
chmod +x "$DESTDIR/usr/local/bin/ceralive"

# Install systemd service
echo "⚙️  Installing systemd service..."
cp ceralive.service "$DESTDIR/etc/systemd/system/"
cp ceralive.socket "$DESTDIR/etc/systemd/system/"

# Install udev rules
echo "🔌 Installing udev rules..."
cp 98-ceralive-audio.rules "$DESTDIR/etc/udev/rules.d/"
cp 99-ceralive-check-usb-devices.rules "$DESTDIR/etc/udev/rules.d/"

# Install web files
echo "🌐 Installing web interface..."
mkdir -p "$DESTDIR/var/www/ceralive"
cp -r public/* "$DESTDIR/var/www/ceralive/"

# The build identity the backend (WorkingDirectory /opt/ceralive) compares a
# UI page's build with.
cp build-id "$DESTDIR/opt/ceralive/build-id"

for file in usr/share/ceralive/carriers/v1.json usr/share/doc/ceralive-device/carriers/THIRD_PARTY_NOTICES.txt; do
    install -d -m0755 "$DESTDIR/${file%/*}"
    install -m0644 -T "$file" "$DESTDIR/$file"
done

# Install configuration
echo "⚙️  Installing configuration..."
mkdir -p "$DESTDIR/etc/ceralive"
cp config.json "$DESTDIR/etc/ceralive/"

# Install scripts
echo "🛠️  Installing utility scripts..."
cp override-ceralive.sh "$DESTDIR/usr/local/bin/"
cp reset-to-default.sh "$DESTDIR/usr/local/bin/"
chmod +x "$DESTDIR/usr/local/bin/override-ceralive.sh" "$DESTDIR/usr/local/bin/reset-to-default.sh"

# Reload systemd and udev
if [[ -z "$DESTDIR" ]]; then
    systemctl daemon-reload
    udevadm control --reload
fi

echo "✅ CeraUI system installed successfully!"
echo ""
echo "To start the service:"
echo "  sudo systemctl enable --now ceralive.service"
echo ""
echo "To check status:"
echo "  sudo systemctl status ceralive.service"
echo ""
echo "Web interface will be available at: http://localhost:8080"
EOF

chmod +x "$TEMP_DIR/install.sh"

# Create uninstall script
cat > "$TEMP_DIR/uninstall.sh" << 'EOF'
#!/bin/bash
set -e

echo "🗑️  Uninstalling CeraUI system..."

# Check if running as root
DESTDIR="${DESTDIR:-}"
if [[ -z "$DESTDIR" && $EUID -ne 0 ]]; then
   echo "❌ This script must be run as root (use sudo)"
   exit 1
fi

# Stop and disable service
if [[ -z "$DESTDIR" ]]; then
    systemctl stop ceralive.service 2>/dev/null || true
    systemctl disable ceralive.service 2>/dev/null || true
fi

# Remove systemd files
rm -f "$DESTDIR/etc/systemd/system/ceralive.service"
rm -f "$DESTDIR/etc/systemd/system/ceralive.socket"

# Remove udev rules
rm -f "$DESTDIR/etc/udev/rules.d/98-ceralive-audio.rules"
rm -f "$DESTDIR/etc/udev/rules.d/99-ceralive-check-usb-devices.rules"

# Remove binary and scripts
rm -f "$DESTDIR/usr/local/bin/ceralive"
rm -f "$DESTDIR/usr/local/bin/override-ceralive.sh"
rm -f "$DESTDIR/usr/local/bin/reset-to-default.sh"
rm -f "$DESTDIR/usr/share/ceralive/carriers/v1.json"
rm -f "$DESTDIR/usr/share/doc/ceralive-device/carriers/THIRD_PARTY_NOTICES.txt"

# Remove web files
if [[ -n "$DESTDIR" ]]; then
    # Only remove archive members in a shared staging root.
    shopt -s globstar nullglob
    for file in public/**; do
        [[ -d "$file" ]] || rm -f "$DESTDIR/var/www/ceralive/${file#public/}"
    done
    rm -f "$DESTDIR/opt/ceralive/build-id"
    exit 0
fi
rm -rf /var/www/ceralive

# Remove configuration (ask user)
read -p "Remove configuration files? [y/N] " -n 1 -r
echo
if [[ $REPLY =~ ^[Yy]$ ]]; then
    rm -rf /etc/ceralive
fi

# Reload systemd and udev
systemctl daemon-reload
udevadm control --reload

echo "✅ CeraUI system uninstalled successfully!"
EOF

chmod +x "$TEMP_DIR/uninstall.sh"

# Create enhanced build info with optimization details
cat > "$TEMP_DIR/build-info.json" << EOF
{
  "product": "CeraUI",
  "brand": "CERALIVE",
  "type": "full-system-optimized",
  "purpose": "Replace ceralive or deploy on custom development devices",
  "version": "${VERSION}",
  "commit": "${COMMIT}",
  "buildDate": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")",
  "nodeVersion": "$(node --version)",
  "bunVersion": "$(bun --version)",
  "architecture": "linux-${ARCHITECTURE}",
  "compatibility": "ceralive replacement compatible",
  "buildOptimizations": {
    "smartCaching": true,
    "bundleSplitting": true,
    "artifactReuse": true,
    "buildTimeReduction": "Up to 60% faster builds"
  },
  "includes": [
    "CeraUI backend binary (as ceralive)",
    "CERALIVE-branded frontend web interface (7 optimized chunks)",
    "Systemd service files (ceralive.service)",
    "Udev rules for hardware detection",
    "Installation and uninstallation scripts",
    "Offline carrier examples and third-party notices",
    "Configuration files"
  ]
}
EOF

# Create README with optimization notes
cat > "$TEMP_DIR/README.md" << EOF
# CeraUI System Distribution Package (OPTIMIZED)

Version: ${VERSION}
Build: ${COMMIT}
Date: $(date -u)
Architecture: ${ARCHITECTURE}

## 🚀 Build Optimizations

This package was built using advanced optimization techniques:

- **Smart Artifact Caching**: Reuses existing builds when possible
- **Bundle Splitting**: Frontend split into 7 optimized chunks (50-434KB each)
- **Architecture-Specific Builds**: Native binaries for ${ARCHITECTURE}
- **APT-Compatible Versioning**: Ready for repository deployment

## Contents

- \`ceralive\` - Main CERALIVE backend binary (${ARCHITECTURE})
- \`public/\` - Optimized web interface files (7 chunks)
- \`*.service\`, \`*.socket\` - Systemd service files
- \`*.rules\` - Udev rules for hardware detection
- \`config.json\` - Default configuration
- \`usr/share/\` - Offline carrier examples and third-party notices
- \`install.sh\` - Automated installation script
- \`uninstall.sh\` - Automated uninstallation script

## Quick Installation

\`\`\`bash
sudo ./install.sh
\`\`\`

## Manual Installation

See the installation scripts for reference or follow the deployment documentation.

## System Requirements

- Linux ${ARCHITECTURE^^} compatible system
- systemd
- udev
- Web browser (for interface access)

## Support

For support and documentation, visit: https://github.com/CERALIVE/CeraUI

Built with the optimized CeraUI build system featuring smart caching and bundle splitting.
EOF

echo "📦 Creating system distribution archive..."

# Create tar.gz
cd "dist/compressed"
tar -czf "${ARCHIVE_NAME}.tar.gz" -C "temp_${ARCHIVE_NAME}" .

cd ../..

# Cleanup temporary directory
rm -rf "dist/compressed/temp_${ARCHIVE_NAME}"

echo "✅ CeraUI system distribution created successfully!"
echo "📍 Location: dist/compressed/"
echo "📦 Files created:"
ls -lah dist/compressed/
echo "📊 Total size: $(du -sh dist/compressed/ | cut -f1)"

echo
echo "⚡ OPTIMIZATION SUMMARY:"
if [ -f ".build-cache/frontend/hash.txt" ]; then
    echo "   • Frontend: Reused cached build (time saved!)"
else
    echo "   • Frontend: Built fresh and cached for next time"
fi

if [ -f ".build-cache/backend/$ARCHITECTURE/hash.txt" ]; then
    echo "   • Backend ($ARCHITECTURE): Reused cached build (time saved!)"
else
    echo "   • Backend ($ARCHITECTURE): Built fresh and cached for next time"
fi

echo
echo "🎯 Next builds will be significantly faster thanks to smart caching!"
