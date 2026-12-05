/**
 * The desk's live API over one WebSocket to this page's server, for as long as the page is open; it reconnects by
 * itself. Its requests and answers (`http-api.ts`) are plain HTTP to the same server, with the page's cookie.
 */
import * as BrowserSocket from "@effect/platform-browser/BrowserSocket";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import { DeskApi, Reply } from "../src/api/api";
import { DeskHttpApi } from "../src/api/http-api";
import { rpcPath } from "../src/api/routes";

export const runtime = ManagedRuntime.make(
	Layer.merge(
		RpcClient.layerProtocolSocket().pipe(
			Layer.provide(
				Socket.layerWebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${rpcPath}`),
			),
			Layer.provide([BrowserSocket.layerWebSocketConstructor, RpcSerialization.layerNdjson]),
		),
		FetchHttpClient.layer,
	),
);

const client = RpcClient.make(DeskApi);

export const withClient = <A, E>(f: (desk: Effect.Success<typeof client>) => Effect.Effect<A, E>) =>
	Effect.scoped(Effect.flatMap(client, f));

const api = HttpApiClient.make(DeskHttpApi, { baseUrl: location.origin });

/** Calls the desk over HTTP; rejects with the desk's refusal, or its message. */
export const call = <A, E>(f: (desk: Effect.Success<typeof api>) => Effect.Effect<A, E>) =>
	runtime.runPromise(Effect.flatMap(api, f));

/**
 * Whether the service still lets this browser in (its cookie, `http.ts`): a refused WebSocket doesn't say why, so this
 * asks for the page itself. Unreachable counts as let in: that's the service being away, not refusing.
 */
export const letIn = Effect.promise(() =>
	fetch("/", { method: "HEAD", cache: "no-store" }).then(
		(response) => response.status !== 401,
		() => true,
	),
);

/**
 * Sends the user's drafts and the files they reference: one multipart POST (`api.ts`'s `Reply`), the files straight
 * from the browser's storage, never read into memory here, so any size goes. Rejects with the desk's refusal.
 */
export async function reply(
	payload: Reply,
	files: ReadonlyArray<{ readonly id: string; readonly name: string; readonly blob: Blob }>,
): Promise<number> {
	const form = new FormData();
	form.append("reply", JSON.stringify(Schema.encodeSync(Reply)(payload)));
	for (const file of files) form.append(file.id, file.blob, file.name);
	return (await call((desk) => desk.reply({ payload: form }))).count;
}
