import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { updateStateSchema } from "@ceraui/rpc";
import {
	assertPinnedInstallSimulation,
	buildAptAllInstallArgs,
	discoverAptAllPackages,
	parseAptSimulation,
} from "../modules/system/apt-all-packages.ts";
import { recoverDetachedAptUpgrade } from "../modules/system/software-update-process.ts";
import { buildDetachedAptAllCommand } from "../modules/system/software-update-service.ts";
import { validateDetachedAptServiceIdentity } from "../modules/system/software-update-service-contract.ts";
import {
	buildAptDiscoveryArgs,
	buildAptUpgradeArgs,
	getUpdateState,
	resetAptReachabilityProbeForTest,
	resetSoftwareUpdateState,
	runSoftwareUpdateCheck,
	runUpdateDiscoveryAndReport,
	setAptCommandRunnerForTest,
	setAptReachabilityProbeForTest,
} from "../modules/system/software-updates.ts";
import {
	buildCeraliveSources,
	reconcileAptChannel,
	setCeraliveSourcesFileForTest,
} from "../modules/system/update-apt-channel.ts";
import {
	readUpdateCapabilities,
	setUpdateCapabilityPathForTest,
} from "../modules/system/update-capabilities.ts";
import { useSessionOwnerForFile } from "./helpers/bind-session-owner.ts";

useSessionOwnerForFile();

// Captured on rock-5b-plus, 2026-09-27, LC_ALL=C apt-cache policy <name>
// and apt-cache policy (unscoped). The foreign source below changes only the
// host and release metadata to exercise a repository the board does not carry.
const credentialPolicy = `ceralive-apt-credentials:
  Installed: 1.0.0
  Candidate: 1.0.1
  Version table:
     1.0.1 990
        500 https://apt.ceralive.tv/dists/stable/binary-arm64 ./ Packages
 *** 1.0.0 990
        500 https://apt.ceralive.tv/dists/stable/binary-arm64 ./ Packages
        100 /var/lib/dpkg/status
`;
const debianPolicy = `libc6:
  Installed: 2.41-12+deb13u4
  Candidate: 2.41-12+deb13u4
  Version table:
 *** 2.41-12+deb13u4 500
        500 https://deb.debian.org/debian trixie/main arm64 Packages
        100 /var/lib/dpkg/status
`;
const foreignPolicy = debianPolicy
	.replaceAll("libc6", "outsider")
	.replaceAll("2.41-12+deb13u4", "2")
	.replace(
		"deb.debian.org/debian trixie/main",
		"foreign.example/debian trixie/main",
	);
const policy = (name: string): string =>
	name === "ceralive-apt-credentials"
		? credentialPolicy
		: name === "libc6"
			? debianPolicy
			: foreignPolicy;
const sourcePolicy = `Package files:
 100 /var/lib/dpkg/status
     release a=now
 500 https://deb.debian.org/debian trixie-updates/main arm64 Packages
     release v=13-updates,o=Debian,a=stable-updates,n=trixie-updates,l=Debian,c=main,b=arm64
     origin deb.debian.org
 500 https://deb.debian.org/debian-security trixie-security/main arm64 Packages
     release v=13,o=Debian,a=stable-security,n=trixie-security,l=Debian-Security,c=main,b=arm64
     origin deb.debian.org
 500 https://deb.debian.org/debian trixie/non-free-firmware arm64 Packages
     release v=13.7,o=Debian,a=stable,n=trixie,l=Debian,c=non-free-firmware,b=arm64
     origin deb.debian.org
 500 https://deb.debian.org/debian trixie/main arm64 Packages
     release v=13.7,o=Debian,a=stable,n=trixie,l=Debian,c=main,b=arm64
     origin deb.debian.org
 500 https://apt.ceralive.tv/dists/stable/binary-arm64 ./ Packages
     release o=CeraLive,a=stable,n=stable,l=CeraLive,c=
     origin apt.ceralive.tv
Pinned packages:
`;
const foreignSource = ` 500 https://foreign.example/debian trixie/main arm64 Packages
     release o=Other,a=stable,n=trixie,l=Other,c=main,b=arm64
     origin foreign.example
`;
const inventory = sourcePolicy.replace(
	"Pinned packages:",
	`${foreignSource}Pinned packages:`,
);
const simulation = `Inst ceralive-apt-credentials [1.0.0] (1.0.1 apt.ceralive.tv [arm64])\nInst libc6 [2.41] (2.41-12+deb13u4 Debian:13.0/stable [arm64])\nInst outsider [1] (2 other [arm64])\nConf ceralive-apt-credentials (1.0.1 apt.ceralive.tv [arm64])\n`;

describe("apt-all-packages admission", () => {
	it.each(["--allow-unauthenticated", "-o", "-y", "+x", ".x", ":x", "~x"])(
		"rejects %s at discovery and both install builders",
		(name) => {
			const pair = { name, version: "1" };
			expect(() =>
				parseAptSimulation(`Inst ${name} (1 Debian [arm64])\n`),
			).toThrow("discovery_failed");
			expect(() => buildAptAllInstallArgs([pair], "any")).toThrow(
				"discovery_failed",
			);
			const install = [
				"-y",
				"--no-download",
				"--no-remove",
				"-o",
				"Dpkg::Options::=--force-confdef",
				"-o",
				"Dpkg::Options::=--force-confold",
				"install",
				`${name}=1`,
			];
			expect(() =>
				buildDetachedAptAllCommand(install, "any", {
					stdout: "/run/ceralive/software-update.stdout",
					stderr: "/run/ceralive/software-update.stderr",
				}),
			).toThrow();
		},
	);

	it("keeps Debian names with internal punctuation at discovery and install", () => {
		const names = [
			"cerastream",
			"libc6",
			"g++",
			"libstdc++6",
			"python3.13",
			"gcc-14",
		];
		for (const name of names) {
			expect(parseAptSimulation(`Inst ${name} (1 Debian [arm64])\n`)).toEqual([
				{ name, version: "1" },
			]);
			const install = buildAptAllInstallArgs([{ name, version: "1" }], "any");
			expect(install.at(-1)).toBe(`${name}=1`);
			expect(
				buildDetachedAptAllCommand(install, "any", {
					stdout: "/run/ceralive/software-update.stdout",
					stderr: "/run/ceralive/software-update.stderr",
				}).at(-1),
			).toContain(`install ${name}=1`);
		}
	});

	it("parses simulation versions and refuses ANY removal", () => {
		expect(parseAptSimulation(simulation)).toEqual([
			{ name: "ceralive-apt-credentials", version: "1.0.1" },
			{ name: "libc6", version: "2.41-12+deb13u4" },
			{ name: "outsider", version: "2" },
		]);
		expect(() => parseAptSimulation(`${simulation}Remv libfoo [1]\n`)).toThrow(
			"removals_required",
		);
		assertPinnedInstallSimulation(
			"Inst ceralive-apt-credentials [1] (1.0.1 apt.ceralive.tv [arm64])\n",
			[{ name: "ceralive-apt-credentials", version: "1.0.1" }],
		);
		expect(() =>
			assertPinnedInstallSimulation(simulation, [
				{ name: "ceralive-apt-credentials", version: "1.0.1" },
			]),
		).toThrow("discovery_failed");
	});

	it("accepts complete apt annotations including multiple origins, architecture and epochs", () => {
		const lines = [
			"Inst rsync [3.4.1+ds1-5+deb13u4] (3.5.0+ds1-0+deb13u1 Debian-Security:13/stable-security [arm64])",
			"Inst ceralive-apt-credentials [1.0.0] (1.0.1 CeraLive:stable [all])",
			"Inst libc6 (2:2.41-12+deb13u4 Debian:13/stable, Debian-Security:13/stable-security [arm64])",
		].join("\n");
		expect(parseAptSimulation(lines)).toEqual([
			{ name: "rsync", version: "3.5.0+ds1-0+deb13u1" },
			{ name: "ceralive-apt-credentials", version: "1.0.1" },
			{ name: "libc6", version: "2:2.41-12+deb13u4" },
		]);
	});

	it.each([
		"Inst foo (1 ; ignore_errors=no Debian [arm64])",
		"Inst foo (1 Debian [arm64]) trailing junk",
		"Inst foo 1 Debian [arm64]",
		"Inst foo (1 Debian [arm64]) (2 Debian [arm64])",
		"Inst foo (1 Debian [arm64])\rgarbage",
		"Inst foo (1 Debian [arm64\x00])",
	])(
		"refuses malformed simulation line %j in both discovery and install preflight",
		(line) => {
			expect(() => parseAptSimulation(`${line}\n`)).toThrow("discovery_failed");
			expect(() =>
				assertPinnedInstallSimulation(`${line}\n`, [
					{ name: "foo", version: "1" },
				]),
			).toThrow("discovery_failed");
		},
	);

	it("filters candidates by origin, excludes held names and pins exactly the actionable set", async () => {
		const seen: string[] = [];
		const result = await discoverAptAllPackages(
			simulation,
			"linux-image-7.2\n",
			async (name) => {
				seen.push(name);
				return policy(name);
			},
			inventory,
		);
		expect(seen).toEqual(["ceralive-apt-credentials", "libc6", "outsider"]);
		expect(result.actionable).toEqual([
			{ name: "ceralive-apt-credentials", version: "1.0.1" },
			{ name: "libc6", version: "2.41-12+deb13u4" },
		]);
		expect(
			result.packages.find((p) => p.name === "ceralive-apt-credentials"),
		).toMatchObject({
			origin: "apt.ceralive.tv",
			layer: "app",
			actionable: true,
		});
		expect(result.packages.find((p) => p.name === "libc6")).toMatchObject({
			origin: "Debian trixie",
			layer: "app",
			actionable: true,
		});
		expect(result.packages.find((p) => p.name === "outsider")?.actionable).toBe(
			false,
		);
		const parsed = updateStateSchema.parse({
			kind: "available",
			identity: { version: "fixture", packages: ["ceralive-apt-credentials"] },
			package_count: 1,
			packages: result.packages,
			actionable_count: 2,
		});
		expect(parsed.kind).toBe("available");
		if (parsed.kind === "available")
			expect(parsed.packages).toEqual(result.packages);
		expect(buildAptAllInstallArgs(result.actionable, "any")).toEqual([
			"-y",
			"--no-download",
			"--no-remove",
			"-o",
			"Dpkg::Options::=--force-confdef",
			"-o",
			"Dpkg::Options::=--force-confold",
			"install",
			"ceralive-apt-credentials=1.0.1",
			"libc6=2.41-12+deb13u4",
		]);
		expect(() =>
			buildAptAllInstallArgs(
				[{ name: "outsider", version: "2;reboot" }],
				"any",
			),
		).toThrow();
		const duplicated = credentialPolicy.replace(
			" *** 1.0.0",
			"        500 https://foreign.example/debian trixie/main arm64 Packages\n *** 1.0.0",
		);
		expect(
			(
				await discoverAptAllPackages(
					simulation,
					"",
					async (name) =>
						name === "ceralive-apt-credentials" ? duplicated : policy(name),
					inventory,
				)
			).actionable.map((p) => p.name),
		).toEqual(["libc6"]);
	});

	it("fails closed on spoofed, missing or conflicting source metadata and disallowed Debian suites", async () => {
		const onlyCredentials =
			"Inst ceralive-apt-credentials [1.0.0] (1.0.1 apt.ceralive.tv [arm64])\n";
		for (const sources of [
			"Package files:\nPinned packages:\n",
			sourcePolicy.replace("o=CeraLive", "o=Other"),
			sourcePolicy.replace("origin apt.ceralive.tv", "origin foreign.example"),
			sourcePolicy.replace(
				"Pinned packages:",
				` 500 https://apt.ceralive.tv/dists/stable/binary-arm64 ./ Packages\n     release o=Other,n=stable,l=Other\n     origin apt.ceralive.tv\nPinned packages:`,
			),
		]) {
			expect(
				(
					await discoverAptAllPackages(
						onlyCredentials,
						"",
						async () => credentialPolicy,
						sources,
					)
				).actionable,
			).toEqual([]);
		}
		const onlyDebian =
			"Inst libc6 [2.41] (2.41-12+deb13u4 Debian:13.0/stable [arm64])\n";
		for (const sources of [
			sourcePolicy.replace(
				"n=trixie,l=Debian,c=main",
				"n=bookworm,l=Debian,c=main",
			),
			sourcePolicy.replace(
				"o=Debian,a=stable,n=trixie,l=Debian,c=main",
				"o=Other,a=stable,n=trixie,l=Debian,c=main",
			),
		]) {
			expect(
				(
					await discoverAptAllPackages(
						onlyDebian,
						"",
						async () => debianPolicy,
						sources,
					)
				).actionable,
			).toEqual([]);
		}
		const spoofed = inventory.replace(
			"o=Other,a=stable,n=trixie,l=Other",
			"o=Debian,a=stable,n=trixie,l=Debian",
		);
		expect(
			(
				await discoverAptAllPackages(
					"Inst outsider [1] (2 other [arm64])\n",
					"",
					async () => foreignPolicy,
					spoofed,
				)
			).actionable,
		).toEqual([]);
	});

	it("admits Debian updates and security only under their captured Release identities", async () => {
		const onlyDebian =
			"Inst libc6 [2.41] (2.41-12+deb13u4 Debian:13.0/stable [arm64])\n";
		for (const [suite, file] of [
			[
				"trixie-updates",
				"https://deb.debian.org/debian trixie-updates/main arm64 Packages",
			],
			[
				"trixie-security",
				"https://deb.debian.org/debian-security trixie-security/main arm64 Packages",
			],
		] as const) {
			const policy = debianPolicy.replace(
				"https://deb.debian.org/debian trixie/main arm64 Packages",
				file,
			);
			const result = await discoverAptAllPackages(
				onlyDebian,
				"",
				async () => policy,
				sourcePolicy,
			);
			expect(result.packages[0]).toMatchObject({
				origin: `Debian ${suite}`,
				layer: "app",
				actionable: true,
			});
		}
	});

	it("refuses the whole transaction when a first-party package is held", async () => {
		await expect(
			discoverAptAllPackages(
				simulation,
				"ceralive-apt-credentials\n",
				async (name) => policy(name),
				inventory,
			),
		).rejects.toThrow("first_party_held_back");
	});

	it("does not offer a stable version below the installed beta candidate or refuse the check", async () => {
		// At priority 990 apt retains the newer installed candidate rather than downgrading.
		const installedBeta = credentialPolicy
			.replace("Installed: 1.0.0", "Installed: 2.0.0")
			.replace("Candidate: 1.0.1", "Candidate: 2.0.0")
			.replace(" *** 1.0.0 990", " *** 2.0.0 100");
		const result = await discoverAptAllPackages(
			"Inst ceralive-apt-credentials [2.0.0] (1.0.1 CeraLive:stable [arm64])\n",
			"",
			async () => installedBeta,
			sourcePolicy,
		);
		expect(result.actionable).toEqual([]);
		expect(result.packages).toEqual([
			{
				name: "ceralive-apt-credentials",
				version: "1.0.1",
				layer: "platform",
				actionable: false,
			},
		]);
	});

	it.each(["legacy", "capable"] as const)(
		"keeps a newer beta-installed package out of the %s roster without a refusal",
		async (mode) => {
			const dir = await mkdtemp(
				path.join(tmpdir(), "ceralive-stable-after-beta-"),
			);
			const capability = path.join(dir, "capabilities.json");
			setUpdateCapabilityPathForTest(capability);
			setCeraliveSourcesFileForTest(path.join(dir, "sources"));
			setAptReachabilityProbeForTest(async () => ({
				ipv4: "ok",
				ipv6: "ok",
				used: "any",
				verdict: "any",
				detail: [],
			}));
			// With stable priority 990, both apt discovery commands report no upgrade
			// for an installed version newer than the stable origin's version.
			setAptCommandRunnerForTest(async (argv) => ({
				exitCode: 0,
				stderr: "",
				stdout:
					argv[1] === "policy"
						? sourcePolicy
						: argv[1] === "showhold"
							? ""
							: "0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n",
			}));
			try {
				if (mode === "capable") {
					await writeFile(
						capability,
						JSON.stringify({
							schema: 1,
							features: ["apt-all-packages"],
							ota_uid: 42041,
							apt_uid: 42042,
						}),
					);
				}
				expect(await runUpdateDiscoveryAndReport()).toBe(null);
				expect(getUpdateState()).toMatchObject({ kind: "idle" });
			} finally {
				setUpdateCapabilityPathForTest(null);
				setCeraliveSourcesFileForTest(null);
				setAptCommandRunnerForTest(null);
				resetAptReachabilityProbeForTest();
				resetSoftwareUpdateState();
				await rm(dir, { recursive: true, force: true });
			}
		},
	);

	it("capability file selects the real discovery path; absent file keeps legacy argv and roster byte-identical", async () => {
		const dir = await mkdtemp(
			path.join(tmpdir(), "ceralive-capability-discovery-"),
		);
		const capability = path.join(dir, "capabilities.json");
		const source = path.join(dir, "ceralive.sources");
		const seen: string[][] = [];
		setUpdateCapabilityPathForTest(capability);
		setCeraliveSourcesFileForTest(source);
		setAptReachabilityProbeForTest(async () => ({
			ipv4: "ok",
			ipv6: "ok",
			used: "any",
			verdict: "any",
			detail: [],
		}));
		setAptCommandRunnerForTest(async (argv) => {
			seen.push([...argv]);
			if (argv[1] === "update") {
				// The refresh must never fetch the stale beta source written by an older UI.
				expect(await readFile(source, "utf8")).toBe(
					buildCeraliveSources("amd64"),
				);
			}
			const result =
				argv[1] === "-s"
					? simulation
					: argv[1] === "showhold"
						? "linux-image-7.2\n"
						: argv[1] === "policy"
							? argv[2]
								? policy(argv[2])
								: inventory
							: `The following packages will be upgraded:\n  cerastream\n1 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\nNeed to get 1 MB of archives.\n`;
			return { exitCode: 0, stdout: result, stderr: "" };
		});
		try {
			expect((await readUpdateCapabilities()).mode).toBe("legacy");
			expect(buildAptDiscoveryArgs("any")).toEqual([
				"/usr/bin/apt-get",
				"dist-upgrade",
				"--assume-no",
			]);
			expect(buildAptUpgradeArgs(["cerastream"], "any")).toEqual([
				"-y",
				"-o",
				"Dpkg::Options::=--force-confdef",
				"-o",
				"Dpkg::Options::=--force-confold",
				"install",
				"cerastream",
			]);
			await runUpdateDiscoveryAndReport();
			expect(seen[0]).toEqual(buildAptDiscoveryArgs("any"));
			expect(getUpdateState()).toMatchObject({
				kind: "available",
				actionable_count: 1,
			});
			expect(await Bun.file(source).exists()).toBe(false);
			resetSoftwareUpdateState();
			seen.length = 0;
			await writeFile(
				capability,
				JSON.stringify({
					schema: 1,
					features: ["apt-all-packages"],
					ota_uid: 42041,
					apt_uid: 42042,
				}),
			);
			await writeFile(source, "old beta sources");
			expect(await runSoftwareUpdateCheck()).toBe(null);
			expect(seen[0]?.[1]).toBe("update");
			expect(seen[1]).toEqual([
				"/usr/bin/apt-get",
				"-s",
				"-o",
				"Debug::NoLocking=1",
				"upgrade",
				"--with-new-pkgs",
			]);
			expect(getUpdateState()).toMatchObject({
				kind: "available",
				actionable_count: 2,
			});
			expect(
				seen.filter((argv) => argv[1] === "policy" && argv.length === 2),
			).toHaveLength(1);
			expect(await readFile(source, "utf8")).toBe(
				buildCeraliveSources("amd64"),
			);
		} finally {
			setUpdateCapabilityPathForTest(null);
			setCeraliveSourcesFileForTest(null);
			setAptCommandRunnerForTest(null);
			resetAptReachabilityProbeForTest();
			resetSoftwareUpdateState();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("capable discovery refuses the entire transaction and publishes a typed notification reason", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "ceralive-apt-refusal-"));
		const capability = path.join(dir, "capabilities.json");
		await writeFile(
			capability,
			JSON.stringify({
				schema: 1,
				features: ["apt-all-packages"],
				ota_uid: 42041,
				apt_uid: 42042,
			}),
		);
		setUpdateCapabilityPathForTest(capability);
		setCeraliveSourcesFileForTest(path.join(dir, "sources"));
		setAptReachabilityProbeForTest(async () => ({
			ipv4: "ok",
			ipv6: "ok",
			used: "any",
			verdict: "any",
			detail: [],
		}));
		let simulated = `${simulation}Remv libfoo [1]\n`;
		let holds = "";
		setAptCommandRunnerForTest(async (argv) => ({
			exitCode: 0,
			stderr: "",
			stdout:
				argv[1] === "-s"
					? simulated
					: argv[1] === "showhold"
						? holds
						: argv[2]
							? policy(argv[2])
							: inventory,
		}));
		try {
			await runUpdateDiscoveryAndReport();
			expect(getUpdateState()).toMatchObject({
				kind: "failed",
				reason: "removals_required",
			});
			resetSoftwareUpdateState();
			simulated = simulation;
			holds = "ceralive-apt-credentials\n";
			expect(await runUpdateDiscoveryAndReport()).toBe("first_party_held_back");
			expect(getUpdateState()).toMatchObject({
				kind: "failed",
				reason: "first_party_held_back",
			});
			setAptReachabilityProbeForTest(async () => ({
				ipv4: "blocked",
				ipv6: "no_route",
				used: "none",
				verdict: "unreachable",
				detail: [],
			}));
			expect(await runSoftwareUpdateCheck()).toBe("repos_unreachable");
			expect(getUpdateState()).toMatchObject({
				kind: "check_failed",
				reason: "repos_unreachable",
			});
			setAptReachabilityProbeForTest(async () => ({
				ipv4: "ok",
				ipv6: "ok",
				used: "any",
				verdict: "any",
				detail: [],
			}));
			expect(await runUpdateDiscoveryAndReport()).toBe("first_party_held_back");
			holds = "";
			expect(await runSoftwareUpdateCheck()).toBeNull();
			expect(getUpdateState().kind).toBe("available");
		} finally {
			setUpdateCapabilityPathForTest(null);
			setCeraliveSourcesFileForTest(null);
			setAptCommandRunnerForTest(null);
			resetAptReachabilityProbeForTest();
			resetSoftwareUpdateState();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("starts one detached wrapper: flock spans download then pinned install", () => {
		const args = buildAptAllInstallArgs(
			[{ name: "cerastream", version: "2026.9.7" }],
			"any",
		);
		const command = buildDetachedAptAllCommand(args, "any", {
			stdout: "/run/ceralive/software-update.stdout",
			stderr: "/run/ceralive/software-update.stderr",
		});
		expect(command.filter((token) => token === "systemd-run")).toHaveLength(1);
		expect(command).toContain("/usr/bin/flock");
		const script = command[command.length - 1] ?? "";
		expect(script).toContain("/usr/bin/apt-get -d -y upgrade --with-new-pkgs");
		expect(script).toContain(
			"/usr/bin/apt-get -y --no-download --no-remove -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install cerastream=2026.9.7",
		);
		expect(script.indexOf("upgrade --with-new-pkgs")).toBeLessThan(
			script.indexOf("install cerastream=2026.9.7"),
		);
		expect(script).not.toContain("; /usr/bin/apt-get");
		const state = (body: string) =>
			`Id=ceralive-software-update.service\nFragmentPath=/run/systemd/transient/ceralive-software-update.service\nDescription=CeraLive software update\nTransient=yes\nType=exec\nRemainAfterExit=yes\nStandardOutput=append\nStandardError=append\nUser=\nExecStartPre=\nExecStartPost=\nExecStart={ path=/usr/bin/flock ; argv[]=/usr/bin/flock -x /run/lock/ceralive-update.lock /bin/sh -ec ${body} ; ignore_errors=no ; start_time=[Mon 2026-09-28 18:05:58 UTC] ; stop_time=[n/a] ; pid=1088904 ; code=(null) ; status=0/0 }\n`;
		expect(() =>
			validateDetachedAptServiceIdentity(state(script)),
		).not.toThrow();
		expect(() =>
			validateDetachedAptServiceIdentity(
				state(script).replace(
					"-x /run/lock/ceralive-update.lock",
					"-x /tmp/foreign",
				),
			),
		).toThrow();
		expect(() =>
			validateDetachedAptServiceIdentity(
				state(script.replace("install cerastream=", "upgrade cerastream=")),
			),
		).toThrow();
	});

	it("recovers the same unit after backend observer exits; the transaction and lock are not owned by the observer", async () => {
		let running = true;
		let starts = 0;
		let release = false;
		const recovered = await recoverDetachedAptUpgrade(
			{ onStdout: () => {}, onStderr: () => {} },
			{
				outputPaths: {
					stdout: "/run/ceralive/software-update.stdout",
					stderr: "/run/ceralive/software-update.stderr",
				},
				prepareOutput: async () => {},
				start: async () => {
					starts++;
				},
				inspect: async () =>
					running
						? { kind: "running" }
						: { kind: "finished", exitCode: 0, cleanup: "stop" },
				cleanup: async () => {
					release = true;
				},
				readOutput: async (_file, offset) => ({
					bytes: new Uint8Array(),
					nextOffset: offset,
				}),
				sleep: async () => {
					expect(release).toBe(false);
					running = false;
				},
			},
		);
		expect(await recovered?.completion).toBe(0);
		expect(starts).toBe(0);
		expect(release).toBe(true);
	});

	it("a real wrapper process keeps its flock after a simulated backend exits and restarts", async () => {
		// Given a real flock holder that only finishes when the test releases it,
		// so no observer delay can let the worker outrun the contention probes.
		const directory = await mkdtemp(
			path.join(tmpdir(), "ceralive-flock-restart-"),
		);
		const lock = path.join(directory, "transaction.lock");
		const started = path.join(directory, "download-started");
		const releaseBarrier = path.join(directory, "release");
		const committed = path.join(directory, "committed");
		const worker = Bun.spawn(
			[
				"/usr/bin/flock",
				"-x",
				lock,
				"/bin/sh",
				"-ec",
				`touch ${started}; while [ ! -e ${releaseBarrier} ]; do sleep 0.01; done; touch ${committed}`,
			],
			{ stdout: "ignore", stderr: "pipe" },
		);
		const probe = async () =>
			Bun.spawnSync(["/usr/bin/flock", "-n", lock, "/bin/true"]).exitCode;
		try {
			for (let i = 0; i < 500 && !(await Bun.file(started).exists()); i++)
				await Bun.sleep(10);
			expect(await Bun.file(started).exists()).toBe(true);
			// When the backend observer exits and a restarted one exits again.
			const backend = Bun.spawn(["/bin/sh", "-ec", "exit 0"]);
			expect(await backend.exited).toBe(0);
			expect(await probe()).not.toBe(0);
			const restartedBackend = Bun.spawn(["/bin/sh", "-ec", "exit 0"]);
			expect(await restartedBackend.exited).toBe(0);
			expect(await probe()).not.toBe(0);
			expect(await Bun.file(committed).exists()).toBe(false);
			// Then the worker still owns the lock until it is released and completes.
			await writeFile(releaseBarrier, "");
			expect(await worker.exited).toBe(0);
			expect(await Bun.file(committed).exists()).toBe(true);
			expect(await probe()).toBe(0);
		} finally {
			await writeFile(releaseBarrier, "").catch(() => {});
			worker.kill();
			await worker.exited;
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("APT channel", () => {
	it.each(["arm64", "amd64"])(
		"builds exactly one stable stanza for %s",
		(arch) => {
			expect(buildCeraliveSources(arch)).toBe(
				`Types: deb\nURIs: https://apt.ceralive.tv/dists/stable/binary-${arch}/\nSuites: ./\nSigned-By: /usr/share/keyrings/ceralive-archive-keyring.gpg\n`,
			);
		},
	);
	it.each(["arm64", "amd64"])(
		"reconciles once in capable mode for %s and leaves legacy files untouched",
		async (arch) => {
			const directory = await mkdtemp(
				path.join(tmpdir(), "ceralive-apt-channel-"),
			);
			const file = path.join(directory, "ceralive.sources");
			try {
				await writeFile(file, "legacy bytes");
				expect(await reconcileAptChannel("legacy", file, arch)).toBe(false);
				expect(await readFile(file, "utf8")).toBe("legacy bytes");
				expect(await reconcileAptChannel("capable", file, arch)).toBe(true);
				expect(await reconcileAptChannel("capable", file, arch)).toBe(false);
				expect(await readFile(file, "utf8")).toBe(buildCeraliveSources(arch));
				expect(
					buildAptAllInstallArgs(
						[{ name: "cerastream", version: "2026.9.7" }],
						"any",
					),
				).not.toContain("--allow-downgrades");
				const stableAfterBeta = await discoverAptAllPackages(
					"0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n",
					"",
					async () => {
						throw new Error("no candidate must be resolved");
					},
					sourcePolicy,
				);
				expect(stableAfterBeta.actionable).toEqual([]);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
	);
});
