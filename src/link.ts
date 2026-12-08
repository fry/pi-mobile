// Keeps one pi process linked to the machine's hub, hosting the hub itself whenever nobody else does.

import { request } from "node:http";
import { LOADED_CODE, runsOldCode } from "./build.ts";
import { Channel } from "./channel.ts";
import { Hub, LINK_PROTOCOL } from "./hub.ts";
import { type Endpoint, ensureServe } from "./expose.ts";
import type { AgentInfo } from "./protocol.ts";
import { PROTOCOL } from "./protocol.ts";
import type { Config } from "./store.ts";

const HUB_KEY = Symbol.for("pi-mobile.hub");
type Global = typeof globalThis & { [HUB_KEY]?: Hub };

/** The hub hosted by this process, if any. Lives on globalThis so it survives /new, /resume and /reload. */
export function processHub(): Hub | undefined {
	return (globalThis as Global)[HUB_KEY];
}

export function closeProcessHub(): void {
	const g = globalThis as Global;
	g[HUB_KEY]?.close();
	g[HUB_KEY] = undefined;
}

async function hostHub(config: Config, secret: string): Promise<boolean> {
	const g = globalThis as Global;
	if (g[HUB_KEY]) return true;
	const hub = new Hub({
		config,
		secret,
		serve: config.tailscale === false || process.env.PI_MOBILE_TAILSCALE === "off" ? undefined : (port) => ensureServe(port),
		onIdle: () => {
			if (g[HUB_KEY] === hub) closeProcessHub();
		},
		onRestart: () => {
			if (g[HUB_KEY] === hub) closeProcessHub();
		},
	});
	try {
		await hub.listen();
	} catch (e: any) {
		hub.close();
		if (e?.code === "EADDRINUSE") return false;
		throw e;
	}
	g[HUB_KEY] = hub;
	return true;
}

export type LinkState =
	| { kind: "connecting" }
	| { kind: "linked"; hubPid: number; endpoints: Endpoint[]; clients: { count: number; names: string[] } }
	| { kind: "error"; message: string };

export interface LinkOptions {
	/** Re-read on every (re)connect, so port and exposure changes apply when the hub restarts. */
	config: () => Config;
	secret: string;
	info: () => AgentInfo;
	onRequest: (m: string, p: any) => unknown;
	onMessage?: (msg: any) => void;
	onState?: (s: LinkState) => void;
	/** Tests: the code this process runs, and whether the files on disk are newer (build.ts). */
	code?: string;
	runsOldCode?: () => boolean;
}

/** Refused connects a pi with old code sits out before it hosts the hub, so a current pi wins the election. */
const OLD_CODE_DEFERS = 3;
/** How long a pi tries to bind the port of an old hub it asked to restart. */
const TAKEOVER_MS = 3000;

export class HubLink {
	private ch?: Channel;
	private stopped = false;
	private attempt = 0;
	private deferred = 0;
	private retry?: NodeJS.Timeout;
	state: LinkState = { kind: "connecting" };
	private readonly opts: LinkOptions;

	constructor(opts: LinkOptions) {
		this.opts = opts;
	}

	get linked(): boolean {
		return this.state.kind === "linked" && !!this.ch?.isOpen;
	}

	start(): void {
		this.stopped = false;
		void this.connect();
	}

	/** `last`: a final message for the hub, delivered before the link closes. */
	stop(last?: unknown): void {
		this.stopped = true;
		clearTimeout(this.retry);
		if (last !== undefined && this.linked && this.ch?.isOpen) {
			this.ch.send(last);
			this.ch.end();
		} else this.ch?.close();
		this.ch = undefined;
	}

	send(msg: unknown): void {
		if (this.linked) this.ch?.send(msg);
	}

	private takingOver = false;

	/**
	 * Asks a hub with old code to restart, then binds its port as soon as it is free: the old pi processes
	 * retry after 200 ms or more, so this pi hosts the next hub. Again each time this pi links to such a hub:
	 * after `/remote restart` every pi races for the port, and one with code from before handover may win
	 * (it doesn't wait for newer code). Only a hub without code starts it, and such a pi never takes over, so
	 * the hub can't go back and forth.
	 */
	private async takeOver(): Promise<void> {
		if (this.takingOver) return;
		this.takingOver = true;
		try {
			await this.request("restart").catch(() => {});
			const end = Date.now() + TAKEOVER_MS;
			while (!this.stopped && Date.now() < end) {
				try {
					if (await hostHub(this.opts.config(), this.opts.secret)) return;
				} catch {
					return;
				}
				await new Promise((r) => setTimeout(r, 20));
			}
		} finally {
			this.takingOver = false;
		}
	}

	request<T = any>(m: string, p?: unknown): Promise<T> {
		if (!this.ch?.isOpen) return Promise.reject(new Error("not connected to the pi-mobile hub"));
		return this.ch.request<T>(m, p, 15_000);
	}

	private setState(s: LinkState): void {
		this.state = s;
		this.opts.onState?.(s);
	}

	private schedule(): void {
		if (this.stopped) return;
		// Jitter keeps two orphaned agents from racing in lockstep; EADDRINUSE settles any race anyway.
		const delay = Math.min(5000, 200 * 2 ** this.attempt++) + Math.random() * 200;
		this.retry = setTimeout(() => void this.connect(), delay);
		this.retry.unref();
	}

	private async connect(): Promise<void> {
		if (this.stopped) return;
		const { secret } = this.opts;
		const config = this.opts.config();
		try {
			const ch = await dial(config.port, secret);
			if (this.stopped) return ch.close();
			this.adopt(ch);
		} catch (e: any) {
			if (this.stopped) return;
			if (e?.code === "ECONNREFUSED" || e?.code === "ECONNRESET") {
				// Old code: give a pi with the current code the chance to host first; host anyway if none does.
				if (this.deferred < OLD_CODE_DEFERS && (this.opts.runsOldCode ?? runsOldCode)()) {
					this.deferred++;
					return this.schedule();
				}
				try {
					if (await hostHub(config, secret)) {
						this.attempt = 0;
						return void this.connect();
					}
				} catch (err: any) {
					this.setState({ kind: "error", message: `cannot host the hub on port ${config.port}: ${err?.message ?? err}` });
				}
			} else {
				this.setState({ kind: "error", message: String(e?.message ?? e) });
			}
			this.schedule();
		}
	}

	private adopt(ch: Channel): void {
		this.ch = ch;
		ch.onRequest = (m, p) => this.opts.onRequest(m, p);
		ch.onMessage = (msg) => {
			if (msg.t === "welcome") {
				this.attempt = 0;
				this.deferred = 0;
				this.setState({ kind: "linked", hubPid: msg.pid, endpoints: msg.endpoints, clients: msg.clients });
				// A hub from before code-aware handover can't hand itself over: take it.
				if (!msg.code && !(this.opts.runsOldCode ?? runsOldCode)()) void this.takeOver();
			} else if (msg.t === "rejected") {
				this.setState({ kind: "error", message: msg.reason });
			} else if (this.state.kind === "linked" && msg.t === "clients") {
				this.setState({ ...this.state, clients: msg.clients });
			} else if (this.state.kind === "linked" && msg.t === "endpoints") {
				this.setState({ ...this.state, endpoints: msg.endpoints });
			}
			this.opts.onMessage?.(msg);
		};
		ch.onClose = () => {
			if (this.ch !== ch) return;
			this.ch = undefined;
			if (this.stopped) return;
			this.setState({ kind: "connecting" });
			this.schedule();
		};
		ch.send({ t: "hello", protocol: PROTOCOL, info: this.opts.info(), code: this.opts.code ?? LOADED_CODE });
	}
}

function dial(port: number, secret: string): Promise<Channel> {
	return new Promise((resolve, reject) => {
		const req = request({
			host: "127.0.0.1",
			port,
			headers: { connection: "Upgrade", upgrade: LINK_PROTOCOL, "x-pi-mobile-secret": secret },
		});
		req.setTimeout(5000, () => req.destroy(Object.assign(new Error("hub did not answer"), { code: "ETIMEDOUT" })));
		req.on("upgrade", (_res, socket, head) => {
			socket.setTimeout(0);
			if (head.length) socket.unshift(head);
			resolve(new Channel(socket));
		});
		req.on("response", (res) => {
			res.resume();
			reject(new Error(`port ${port} is used by something that is not a pi-mobile hub (HTTP ${res.statusCode}); choose another port in /remote settings`));
		});
		req.on("error", reject);
		req.end();
	});
}
