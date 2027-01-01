#!/bin/bash
# Shared build functions for optimized artifact caching
# This eliminates build redundancy by reusing compatible artifacts

set -e

# Resolve this checkout from the sourced file, not the caller's directory. Build
# scripts are also invoked from the parent CeraLive workspace during local QA.
BUILD_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
readonly BUILD_REPO_ROOT

# Configuration
CACHE_DIR="$BUILD_REPO_ROOT/.build-cache"
FRONTEND_CACHE="$CACHE_DIR/frontend"
BACKEND_CACHE="$CACHE_DIR/backend"

# Ensure cache directories exist
mkdir -p "$CACHE_DIR" "$FRONTEND_CACHE"

# Common build configuration functions
get_version() {
    echo "${BUILD_VERSION:-$(git -C "$BUILD_REPO_ROOT" describe --tags --abbrev=0 2>/dev/null | sed 's/v//' || echo "1.0.0")}"
}

get_commit() {
    git -C "$BUILD_REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo "unknown"
}

# The repo's own CalVer bump artifact (docs/APT_VERSION_CONTROL.md → "Per-Repo
# Bump Artifact": CeraUI owns its version in the root package.json). This is the
# SAME source vite.federation.config.ts reads, so a device's Versions row, the
# federation bundle path, and the release tag cannot name three different builds.
# Deliberately NOT get_version(), which falls back to "1.0.0" in a tagless
# checkout — an untagged local build must still stamp the real CalVer.
get_ceraui_version() {
    bun -p "require('$BUILD_REPO_ROOT/package.json').version" 2>/dev/null
}

get_build_date() {
    date -u +"%Y%m%dT%H%M%S"
}

get_architecture() {
    if [ -n "$BUILD_ARCH" ]; then
        echo "$BUILD_ARCH"
    else
        # Auto-detect architecture
        case "$(uname -m)" in
            x86_64) echo "amd64" ;;
            aarch64) echo "arm64" ;;
            *)
                echo "⚠️  Unsupported architecture: $(uname -m)" >&2
                echo "Supported architectures: amd64 (x86_64), arm64 (aarch64)" >&2
                return 1
                ;;
        esac
    fi
}

# Get current git state for cache validation
get_git_hash() {
    git -C "$BUILD_REPO_ROOT" rev-parse HEAD 2>/dev/null || echo "unknown"
}

# The production build inputs of component $1, into the array named by $2.
build_input_paths() {
    local -n paths="$2"
    paths=(
        package.json
        bun.lock
        .bun-version
        tsconfig.json
        config.json
        apps/backend/setup.json
        packages
        scripts/build
        deployment
    )

    case "$1" in
        frontend) paths+=(apps/frontend) ;;
        backend) paths+=(apps/backend) ;;
        *) return 1 ;;
    esac
}

hash_build_inputs() {
    local component="$1"
    local path
    local -a inputs
    build_input_paths "$component" inputs || return 1

    (
        cd "$BUILD_REPO_ROOT"
        for path in "${inputs[@]}"; do
            if [ -f "$path" ]; then
                printf '%s\0' "$path"
            elif [ -d "$path" ]; then
                find "$path" \
                    -type d \( -name node_modules -o -name test-results -o -name dist -o -name .svelte-kit -o -name playwright-report -o -name coverage \) -prune -o \
                    -type f ! -name config.json ! -name auth_tokens.json -print0
            fi
        done | LC_ALL=C sort -zu | while IFS= read -r -d '' path; do
            printf '%s\0' "$path"
            sha256sum "$path"
        done | sha256sum | cut -d' ' -f1
    )
}

get_frontend_hash() {
    hash_build_inputs frontend
}

# The build identity (CERAUI_BUILD_ID): a hash of the git-tracked content of the
# frontend's build inputs. Generated files and caches are untracked, so they
# never change it, and every artifact built from one checkout gets the same one.
compute_build_id() {
    local -a inputs
    build_input_paths frontend inputs
    (
        set -o pipefail
        cd "$BUILD_REPO_ROOT"
        git ls-files -z -- "${inputs[@]}" | LC_ALL=C sort -z | while IFS= read -r -d '' path; do
            [ -f "$path" ] || continue
            printf '%s\0' "$path"
            sha256sum "$path"
        done | sha256sum | cut -d' ' -f1
    )
}

# Derive CERAUI_BUILD_ID once, before any generation step, and export it to every
# later step (the frontend build embeds it; the packaging stamps it). A caller
# that already set it keeps its value.
ensure_build_id() {
    if [ -z "${CERAUI_BUILD_ID:-}" ]; then
        CERAUI_BUILD_ID="ceraui-build-$(compute_build_id)" || return 1
    fi
    export CERAUI_BUILD_ID
}

# The frontend bundle under $1 must carry CERAUI_BUILD_ID: a package whose stamp
# names another build than its bundle fails here, never warns.
assert_bundle_build_id() {
    if [ -z "${CERAUI_BUILD_ID:-}" ]; then
        log_error "CERAUI_BUILD_ID is not set"
        return 1
    fi
    if ! grep -rqF -- "$CERAUI_BUILD_ID" "$1"; then
        log_error "The frontend bundle in $1 does not carry CERAUI_BUILD_ID ($CERAUI_BUILD_ID)"
        return 1
    fi
}

get_backend_hash() {
    hash_build_inputs backend
}

# Input hashes choose a build. Separately bind every emitted path and byte,
# including precompressed companions, to the frontend that populated the cache.
hash_frontend_output() (
    set -o pipefail
    [[ ! -L "$1" ]] || return 1
    cd "$1" || return 1
    local special
    special=$(find . ! -type d ! -type f -print -quit) || return 1
    [[ -z "$special" ]] || return 1
    find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum --zero -- | sha256sum
)

# Check if frontend cache is valid
is_frontend_cache_valid() {
    if [ ! -f "$FRONTEND_CACHE/hash.txt" ] || [ ! -d "$FRONTEND_CACHE/public" ]; then
        return 1
    fi

    local cached_hash
    local current_hash
    cached_hash=$(cat "$FRONTEND_CACHE/hash.txt")
    current_hash=$(get_frontend_hash)

    # A frontend built under another identity would name the wrong build.
    [ "$(cat "$FRONTEND_CACHE/build-id.txt" 2>/dev/null)" = "${CERAUI_BUILD_ID:-}" ] || return 1
    [ "$cached_hash" = "$current_hash" ]
}

# Check if backend cache is valid for specific architecture
is_backend_cache_valid() {
    local arch=$1
    local cache_path="$BACKEND_CACHE/$arch"

    if [ ! -f "$cache_path/hash.txt" ] || [ ! -f "$cache_path/ceralive" ]; then
        return 1
    fi

    local cached_hash
    local current_hash
    cached_hash=$(cat "$cache_path/hash.txt")
    current_hash=$(get_backend_hash)

    [ "$cached_hash" = "$current_hash" ]
}

# Build frontend only (architecture independent)
build_frontend_only() {
    echo "🎨 Building frontend (architecture independent)..."

    if is_frontend_cache_valid; then
        # Replace rather than merge into a deployment-supplied public tree.
        rm -rf dist/public || return 1
        cp -r "$FRONTEND_CACHE/public" dist/ || return 1
        local restored
        if ! restored=$(hash_frontend_output dist/public) ||
            [[ ! -f "$FRONTEND_CACHE/output.sha256" || "$restored" != "$(<"$FRONTEND_CACHE/output.sha256")" ]]; then
            log_error "Frontend cache content mismatch"
            rm -rf dist/public
            return 1
        fi
        echo "✅ Frontend cache valid - reusing existing build"
        bun "$BUILD_REPO_ROOT/scripts/ci/notification-bundle.ts" || return $?
        return 0
    fi

    echo "🔄 Frontend changes detected - rebuilding..."

    (
        cd "$BUILD_REPO_ROOT/apps/frontend"
        VITE_BRAND=CERALIVE bun run build
    )

    # Cache the result
    rm -f "$FRONTEND_CACHE/hash.txt"
    rm -rf "$FRONTEND_CACHE/public"
    hash_frontend_output dist/public > "$FRONTEND_CACHE/output.sha256" || return 1
    cp -r dist/public "$FRONTEND_CACHE/"
    printf '%s\n' "${CERAUI_BUILD_ID:-}" > "$FRONTEND_CACHE/build-id.txt"
    get_frontend_hash > "$FRONTEND_CACHE/hash.txt"

    echo "✅ Frontend built and cached"
}

# Build backend only for specific architecture
build_backend_only() {
    local arch=${1:-arm64}
    echo "🔧 Building backend for $arch architecture..."

    local cache_path="$BACKEND_CACHE/$arch"
    mkdir -p "$cache_path"

    if is_backend_cache_valid "$arch"; then
        echo "✅ Backend cache valid for $arch - reusing existing build"
        cp "$cache_path/ceralive" dist/
    else
        echo "🔄 Backend changes detected for $arch - rebuilding..."

        # Build backend for specific architecture
        BUILD_ARCH=$arch bun run --filter backend build:backend-only

        # Cache the binary
        cp dist/ceralive "$cache_path/"
        get_backend_hash > "$cache_path/hash.txt"

        echo "✅ Backend built and cached for $arch"
    fi

    # Always copy deployment files (they rarely change, and this ensures consistency)
    bash "$BUILD_REPO_ROOT/scripts/build/copy-deployment.sh" dist
}

# Smart build function that uses caching
smart_build() {
    local arch=${BUILD_ARCH:-arm64}
    echo "🚀 Smart build for $arch architecture using artifact caching"
    ensure_build_id
    log_info "Build identity: $CERAUI_BUILD_ID"

    # Clean dist directory
    rm -rf dist
    mkdir -p dist

    # Build components separately with caching
    build_backend_only "$arch"
    build_frontend_only

    echo "✅ Smart build completed for $arch"
}

# Clean all caches
clean_cache() {
    echo "🧹 Cleaning build cache..."
    rm -rf "$CACHE_DIR"
    echo "✅ Build cache cleaned"
}

# Show cache status
cache_status() {
    echo "📊 Build Cache Status:"
    echo

    if [ -d "$CACHE_DIR" ]; then
        echo "Cache directory: $(du -sh "$CACHE_DIR" | cut -f1)"

        if [ -d "$FRONTEND_CACHE" ]; then
            if is_frontend_cache_valid; then
                echo "✅ Frontend cache: VALID ($(du -sh "$FRONTEND_CACHE" | cut -f1))"
            else
                echo "❌ Frontend cache: INVALID"
            fi
        else
            echo "❌ Frontend cache: NOT FOUND"
        fi

        for arch in arm64 amd64; do
            if [ -d "$BACKEND_CACHE/$arch" ]; then
                if is_backend_cache_valid "$arch"; then
                    echo "✅ Backend cache ($arch): VALID ($(du -sh "$BACKEND_CACHE/$arch" | cut -f1))"
                else
                    echo "❌ Backend cache ($arch): INVALID"
                fi
            else
                echo "❌ Backend cache ($arch): NOT FOUND"
            fi
        done
    else
        echo "❌ No cache directory found"
    fi
}

# Common logging and error handling functions
log_info() {
    echo "ℹ️  $1"
}

log_success() {
    echo "✅ $1"
}

log_warning() {
    echo "⚠️  $1" >&2
}

log_error() {
    echo "❌ $1" >&2
}

log_step() {
    echo "🔧 $1"
}

# Validate required tools
validate_tools() {
    local tools=("$@")
    local missing=()

    for tool in "${tools[@]}"; do
        if ! command -v "$tool" &> /dev/null; then
            missing+=("$tool")
        fi
    done

    if [ ${#missing[@]} -ne 0 ]; then
        log_error "Missing required tools: ${missing[*]}"
        return 1
    fi
}

# Create directory with logging
ensure_dir() {
    local dir="$1"
    if [ ! -d "$dir" ]; then
        log_step "Creating directory: $dir"
        mkdir -p "$dir"
    fi
}

# Performance monitoring functions
PERF_DIR="$CACHE_DIR/performance"
PERF_LOG="$PERF_DIR/build-history.json"

# Initialize performance monitoring
init_performance_monitoring() {
    ensure_dir "$PERF_DIR"

    if [ ! -f "$PERF_LOG" ]; then
        echo '{"builds": [], "baselines": {}}' > "$PERF_LOG"
    fi
}

# Start timing a build operation
start_timer() {
    local operation="$1"
    ensure_dir "$PERF_DIR"
    date +%s > "$PERF_DIR/${operation}_start.tmp"
}

# End timing and record performance data
end_timer() {
    local operation="$1"
    local start_file="$PERF_DIR/${operation}_start.tmp"

    if [ ! -f "$start_file" ]; then
        log_warning "No start time found for operation: $operation"
        return 1
    fi

    local start_time
    local end_time
    start_time=$(cat "$start_file")
    end_time=$(date +%s)
    local duration=$((end_time - start_time))

    rm -f "$start_file"
    echo "$duration"
}

# Record build performance metrics
record_build_metrics() {
    local operation="$1"
    local duration="$2"
    local architecture="$3"
    init_performance_monitoring

    # Get bundle sizes if available
    local bundle_sizes=""
    if [ -d "dist/public/assets" ]; then
        bundle_sizes=$(find dist/public/assets -name "*.js" -exec du -b {} \; | awk '{sum+=$1} END {print sum}')
    fi

    # Create performance record
    local timestamp
    local commit
    local version
    timestamp=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
    commit=$(get_commit)
    version=$(get_version)

    # Add record to performance log (simplified approach)
    local temp_log="$PERF_DIR/temp.json"
    if jq --arg op "$operation" --arg dur "$duration" --arg arch "$architecture" \
        --arg ts "$timestamp" --arg commit "$commit" --arg version "$version" --arg bundle "$bundle_sizes" \
        '.builds += [{
            "timestamp": $ts,
            "operation": $op,
            "duration": ($dur | tonumber),
            "architecture": $arch,
            "commit": $commit,
            "version": $version,
            "bundleSize": ($bundle | tonumber // 0),
            "cacheHit": false
        }]' "$PERF_LOG" > "$temp_log" 2>/dev/null && mv "$temp_log" "$PERF_LOG"; then
        return
    else
        log_info "Performance recorded: $operation took ${duration}s"
    fi
}

# Show performance statistics
show_performance_stats() {
    init_performance_monitoring

    if [ ! -s "$PERF_LOG" ]; then
        log_info "No performance data available yet"
        return
    fi

    log_info "📊 Build Performance Statistics"
    echo

    # Try to use jq for nice formatting, fallback to basic info
    if command -v jq &> /dev/null; then
        local total_builds
        total_builds=$(jq '.builds | length' "$PERF_LOG")
        log_info "Total builds recorded: $total_builds"

        if [ "$total_builds" -gt 0 ]; then
            local avg_duration
            avg_duration=$(jq '.builds | map(.duration) | add / length' "$PERF_LOG")
            log_info "Average build time: ${avg_duration}s"

            local last_build
            last_build=$(jq -r '.builds[-1] | "Last: \(.operation) (\(.architecture)) - \(.duration)s on \(.timestamp)"' "$PERF_LOG")
            log_info "$last_build"
        fi
    else
        log_info "Performance log exists ($(wc -l < "$PERF_LOG") entries)"
        log_info "Install 'jq' for detailed performance statistics"
    fi
}

# Check for performance regressions
check_regression() {
    local current_duration="$1"
    local operation="$2"
    local threshold="20"  # 20% regression threshold

    init_performance_monitoring

    if command -v jq &> /dev/null && [ -s "$PERF_LOG" ]; then
        # Get average of last 5 builds for this operation
        local avg_recent
        avg_recent=$(jq --arg op "$operation" \
            '[.builds[] | select(.operation == $op)][-5:] | map(.duration) | add / length' "$PERF_LOG" 2>/dev/null)

        if [ "$avg_recent" != "null" ] && [ -n "$avg_recent" ]; then
            local regression_check
            regression_check=$(printf '%s\n' "$current_duration $avg_recent $threshold" | awk '{
                if ($1 > $2 * (1 + $3/100)) {
                    print "true"
                } else {
                    print "false"
                }
            }')

            if [ "$regression_check" = "true" ]; then
                log_warning "⚠️  PERFORMANCE REGRESSION DETECTED!"
                log_warning "Current: ${current_duration}s, Recent average: ${avg_recent}s"
                log_warning "This is >$threshold% slower than recent builds"
                return 1
            fi
        fi
    fi

    return 0
}

# Enhanced smart build with performance monitoring
smart_build_monitored() {
    local arch=${BUILD_ARCH:-arm64}
    log_info "🚀 Smart build for $arch architecture with performance monitoring"

    start_timer "smart_build"

    # Call original smart build
    smart_build

    local duration
    duration=$(end_timer "smart_build")
    log_success "Smart build completed in ${duration}s"

    # Record metrics
    record_build_metrics "smart_build" "$duration" "$arch"

    # Check for regressions
    if ! check_regression "$duration" "smart_build"; then
        log_info "Consider investigating what might have caused the slowdown"
    fi

    return 0
}

# Export all functions for use in other scripts
export -f get_version get_commit get_build_date get_architecture get_ceraui_version
export -f get_git_hash build_input_paths hash_build_inputs get_frontend_hash get_backend_hash
export -f compute_build_id ensure_build_id assert_bundle_build_id
export -f is_frontend_cache_valid is_backend_cache_valid hash_frontend_output
export -f build_frontend_only build_backend_only smart_build smart_build_monitored
export -f clean_cache cache_status
export -f log_info log_success log_warning log_error log_step
export -f validate_tools ensure_dir
export -f init_performance_monitoring start_timer end_timer record_build_metrics
export -f show_performance_stats check_regression
