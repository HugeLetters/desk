/** The desk service as the tools and `/desk-mode` call it: through the connection, and never for longer than `timeout`. */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { AbsolutePath } from "../model/paths";
import * as Connection from "./connection";

export interface Calls {
	/**
	 * Runs `f` against the service's requests (`http-api.ts`), once this instance is connected. A desk call takes milliseconds; one still running
	 * after `timeout` (waiting for the connection included) means the service is stuck, and the agent (or the user, for
	 * /desk-mode) hears so instead of waiting for good.
	 */
	readonly service: <A, E>(
		f: (api: Connection.Api) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | Connection.DeskError>;
	/** Runs `f` against the service's live API (`api.ts`), within the same time. */
	readonly live: <A, E>(
		f: (client: Connection.Client) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | Connection.DeskError>;
	/** `url` with the token, once connected (`Connection.authorize`), within the same time. */
	readonly authorize: (url: URL) => Effect.Effect<URL, Connection.DeskError>;
	/** Whether the desk can be used at all: fails, saying why, while the plugin can't run (a setting isn't valid). */
	readonly available: Effect.Effect<void, Connection.DeskError>;
}

/** The calls of a plugin that can't run: each fails with `message`, and nothing connects. */
export const unavailable = (message: string): Calls => {
	const failure = Effect.fail(new Connection.DeskError({ message }));
	return { service: () => failure, live: () => failure, authorize: () => failure, available: failure };
};

/** `registration`: the service's `service.json`, whose pid the user can kill. */
export const make = (
	connection: Connection.Connection,
	timeout: Duration.Duration,
	registration: AbsolutePath,
): Calls => {
	const within = Effect.timeoutOrElse({
		duration: timeout,
		orElse: () =>
			new Connection.DeskError({
				message: `The desk service didn't answer within ${Duration.format(timeout)}; it may be stuck. The user can restart it: kill the pid in ${registration}.`,
			}),
	});

	return {
		service: (f) => within(Effect.flatMap(connection.api, f)),
		live: (f) => within(Effect.flatMap(connection.client, f)),
		authorize: (url) => within(connection.authorize(url)),
		available: Effect.void,
	};
};
