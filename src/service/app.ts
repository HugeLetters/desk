/**
 * The desk service, assembled: the store (`Storage`, on disk) and the desk on it, the projects, delivery, and the one
 * server: the page and the API (`/api`, `/rpc`). OpenCode is reached only through the plugin instances connected there; tests
 * connect fake ones.
 */
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type { Port } from "../model/paths";
import { Token } from "../shared/token";
import { Clients } from "./clients";
import * as Delivery from "./delivery/delivery";
import { Desk } from "./desk";
import { OpenCode } from "./opencode/opencode";
import { Sessions } from "./opencode/sessions";
import { Storage } from "./storage/storage";
import { Api } from "./transport/api";
import * as Http from "./transport/http";

/** The service's configuration; the store is the `home` setting's (`Settings.files`), read where it's opened. */
export interface Config {
	/**
	 * The server's port; taken by another program, the service doesn't start (`Http.PortTaken`). 0 (tests only): any
	 * free one.
	 */
	readonly port: Port | 0;
	/** How long the service waits without clients before `Clients.idle` completes. */
	readonly idle: Duration.Input;
	/**
	 * How often undelivered messages are tried again, besides whenever a plugin instance connects.
	 * @default "30 seconds"
	 */
	readonly retry?: Duration.Input | undefined;
	/**
	 * Whether this service is the outdated side when a plugin's protocol differs.
	 * @default whether the contract's code on disk changed since it loaded (`changedOnDisk`, `rpc.ts`)
	 */
	readonly outdated?: Effect.Effect<boolean, never, FileSystem.FileSystem> | undefined;
}

/**
 * Needs the platform (`BunServices.layer`), the settings (a `ConfigProvider`, `Settings.layer`) and the secrets the
 * store's token is in (`Secrets`: the Keychain's, `Token.secrets`, or in memory): provided where the service is run,
 * `main.ts` or the tests.
 */
export const layer = (config: Config) => {
	const core = Layer.mergeAll(Desk.layer, Sessions.layer, Delivery.Failures.layer).pipe(
		Layer.provideMerge(OpenCode.layer),
		Layer.provideMerge(Clients.layer(config.idle)),
	);

	// Once the server is up, the registration says where.
	const publish = Layer.effectDiscard(
		Effect.gen(function* () {
			const api = yield* Api;
			yield* (yield* Storage).publish({ url: api.url });
		}),
	);
	return Layer.mergeAll(Http.layer(config.outdated), Delivery.layer(config.retry)).pipe(
		Layer.provideMerge(publish),
		Layer.provideMerge(Api.layer),
		Layer.provideMerge(Http.server(config.port)),
		Layer.provideMerge(core),
		// Once the store is this service's: its token, from the Keychain (made the first time).
		Layer.provideMerge(Token.layer),
		// The store first, and with it its lock: nothing else starts while another service has the store.
		Layer.provideMerge(Storage.layer()),
	);
};
