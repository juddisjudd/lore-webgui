import { Code, ConnectError } from "@connectrpc/connect"
import { connectNodeAdapter } from "@connectrpc/connect-node"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Layer, Option, Redacted } from "effect"
import { createServer, type Http2Server } from "node:http2"
import type { AddressInfo } from "node:net"
import { CurrentUser, OPEN_ACCESS, type Viewer } from "../src/auth/CurrentUser.ts"
import { Settings } from "../src/config.ts"
import { Action, NodeType } from "../src/gen/lore/thin_client/v1/model_pb.ts"
import { ThinClientService } from "../src/gen/lore/thin_client/v1/thin_client_pb.ts"
import { Lore } from "../src/lore/Lore.ts"

const REPO = "0123456789abcdef0123456789abcdef"
const KNOWN = "aa".repeat(32)
const MISSING = "bb".repeat(32)
const LINKED = "cd".repeat(16)

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"))
const address = (byte: string) => ({ hash: bytes(byte.repeat(32)), context: bytes("01".repeat(16)) })
const partition = { payload: { case: "partition" as const, value: { index: 1, linkPartition: bytes(LINKED) } } }
const node = (path: string, nodeType: NodeType, linkRepositoryIndex = 0) => ({
	payload: { case: "node" as const, value: { path, nodeType, address: address("11"), linkRepositoryIndex, lastRevisionIndex: 0 } }
})
const edit = (path: string, nodeType: NodeType, linkRepositoryIndex = 0) => ({
	path,
	nodeType,
	action: Action.KEEP,
	contentFrom: address("11"),
	contentTo: address("22"),
	linkRepositoryIndex
})

let server: Http2Server
let grpcUrl: string
let calls: Array<{ signature: string; authorization: string | null }> = []

beforeAll(async () => {
	const handler = connectNodeAdapter({
		grpc: true,
		routes: (router) =>
			router.service(ThinClientService, {
				async *revisionTree(request) {
					if (request.pathPrefix === "lib") {
						yield partition
						yield node("lib/tool.txt", NodeType.FILE, 1)
						return
					}
					if (request.includeLastRevision) {
						yield {
							payload: {
								case: "revision" as const,
								value: {
									index: 1,
									revision: { signature: bytes(KNOWN), commitMessage: "Add own\n\nDetails", committedBy: "ana", timestamp: 5n }
								}
							}
						}
					}
					const own = node("own.txt", NodeType.FILE)
					own.payload.value.lastRevisionIndex = request.includeLastRevision ? 1 : 0
					yield own
					yield partition
					yield node("lib", NodeType.LINK, 1)
				},
				async *revisionDiff() {
					yield { payload: { case: "change" as const, value: edit("own.txt", NodeType.FILE) } }
					yield partition
					yield { payload: { case: "change" as const, value: edit("lib", NodeType.LINK, 1) } }
					yield { payload: { case: "change" as const, value: edit("lib/tool.txt", NodeType.FILE, 1) } }
					yield {
						payload: {
							case: "conflict" as const,
							value: { changeFrom: edit("lib/c.txt", NodeType.FILE, 1), changeTo: edit("lib/c.txt", NodeType.FILE, 1) }
						}
					}
				},
				revisionInfo: (request, context) => {
					const signature = request.query.case === "signature" ? Buffer.from(request.query.value).toString("hex") : ""
					calls.push({ signature, authorization: context.requestHeader.get("authorization") })
					if (signature !== KNOWN) throw new ConnectError("no such revision", Code.NotFound)
					return { revision: { signature: request.query.value as Uint8Array, commitMessage: "first", timestamp: 1n } }
				}
			})
	})
	server = createServer(handler)
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	grpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => {
	server.close()
})

beforeEach(() => {
	calls = []
})

const viewer = (username: string): Viewer => ({ user: { ...OPEN_ACCESS.user, username }, session: null })

const run = <A, E>(program: Effect.Effect<A, E, Lore>, overrides: Parameters<typeof Settings.make>[0] = {}) =>
	Effect.runPromise(
		Effect.scoped(program.pipe(Effect.provide(Lore.layer.pipe(Layer.provide(Settings.make({ grpcUrl, ...overrides }))))))
	)

const revision = (signature: string, as: Viewer | null = null) =>
	Lore.use((lore) => lore.revision(REPO, signature)).pipe(Effect.provideService(CurrentUser, as))

describe("revision lookups", () => {
	test("ask Lore once per revision and caller", async () => {
		const result = await run(
			Effect.gen(function* () {
				const first = yield* revision(KNOWN, viewer("ana"))
				const again = yield* revision(KNOWN, viewer("ana"))
				yield* revision(KNOWN, viewer("ben"))
				return { first, again }
			})
		)
		expect(result.first.message).toBe("first")
		expect(result.again).toEqual(result.first)
		expect(calls.map((c) => c.signature)).toEqual([KNOWN, KNOWN])
		expect(calls.map((c) => c.authorization?.startsWith("Bearer "))).toEqual([true, true])
		expect(calls[0]?.authorization).not.toBe(calls[1]?.authorization)
	})

	test("share one answer across users when the gateway has its own token", async () => {
		await run(
			Effect.gen(function* () {
				yield* revision(KNOWN, viewer("ana"))
				yield* revision(KNOWN, viewer("ben"))
			}),
			{ token: Option.some(Redacted.make("service-token")) }
		)
		expect(calls).toEqual([{ signature: KNOWN, authorization: "Bearer service-token" }])
	})

	test("do not remember a missing revision", async () => {
		const tags = await run(
			Effect.gen(function* () {
				const first = yield* Effect.flip(revision(MISSING))
				const second = yield* Effect.flip(revision(MISSING))
				return [first._tag, second._tag]
			})
		)
		expect(tags).toEqual(["NotFound", "NotFound"])
		expect(calls).toHaveLength(2)
	})
})

describe("linked repositories", () => {
	const as = <A, E>(program: Effect.Effect<A, E, Lore>) =>
		run(program.pipe(Effect.provideService(CurrentUser, null)))

	test("tree entries name the repository that holds their content", async () => {
		const root = await as(Lore.use((lore) => lore.tree(REPO, KNOWN)))
		expect(root.children.map((c) => [c.path, c.repository])).toEqual([
			["lib", LINKED],
			["own.txt", REPO]
		])
	})

	test("a listing names the last change of each entry, or none when Lore does not say", async () => {
		const root = await as(Lore.use((lore) => lore.tree(REPO, KNOWN)))
		expect(root.lastChanges).toEqual([
			{ signature: KNOWN, repository: REPO, message: "Add own", author: "ana", timestamp: 5 }
		])
		expect(root.children.map((c) => [c.path, c.lastChange])).toEqual([
			["lib", null],
			["own.txt", KNOWN]
		])
		const link = await as(Lore.use((lore) => lore.tree(REPO, KNOWN, "lib")))
		expect(link.lastChanges).toEqual([])
	})

	test("opening a link lists the files inside it", async () => {
		const link = await as(Lore.use((lore) => lore.tree(REPO, KNOWN, "lib")))
		expect(link.entry).toMatchObject({ kind: "link", address: null })
		expect(link.children.map((c) => [c.path, c.repository])).toEqual([["lib/tool.txt", LINKED]])
	})

	test("changes and conflicts name the repository, and links have no content to diff", async () => {
		const diff = await as(Lore.use((lore) => lore.changes(REPO, KNOWN, MISSING)))
		expect(diff.changes.map((c) => [c.path, c.repository, c.contentTo !== null])).toEqual([
			["lib", LINKED, false],
			["lib/tool.txt", LINKED, true],
			["own.txt", REPO, true]
		])
		expect(diff.conflicts.map((c) => [c.ours.repository, c.theirs.repository])).toEqual([[LINKED, LINKED]])
	})
})
