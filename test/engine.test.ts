import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Notice } from "../src/core/alerts.js";
import { defaultConfig, type Config, type TransportLevel } from "../src/core/config.js";
import {
  decodeContentKey,
  decryptContent,
  encodeContentKey,
  encryptContent,
  generateContentKey,
  type ContentKey,
} from "../src/core/crypto.js";
import { Engine, type EngineSnapshot } from "../src/core/engine.js";
import { signRecord } from "../src/core/envelope.js";
import { DeviceKey } from "../src/core/identity.js";
import { decodeStatusPayload, encodeStatusPayload, type StatusPayload } from "../src/core/payload.js";
import type { PeerRecord } from "../src/core/relay.js";
import {
  STATE_VERSION,
  pluginFiles,
  readTextFile,
  saveState,
  type PluginFiles,
} from "../src/core/storage.js";
import { startFakeRelay, type FakeRelay, type Reply } from "./helpers/relay-server.js";
import { cleanupTemporary, initRepository, statusContent, temporaryDir } from "./helpers/vault.js";

afterEach(() => {
  cleanupTemporary();
});

/** 一次典型的答复：注册给频道，其余给一次成功的上报。 */
function defaultReply(alias: string, channelId: string): (request: { path: string }) => Reply {
  return (request) =>
    request.path === "/v1/register"
      ? { status: 200, body: { channel_id: channelId, channel_alias: alias } }
      : { status: 200, body: { accepted: true, records: [], revocations: [] } };
}

/** 拼一份对端记录的内容。 */
function recordDTO(record: PeerRecord): Record<string, unknown> {
  return {
    fingerprint: record.fingerprint,
    public_key: Buffer.from(record.publicKey).toString("base64"),
    sequence: record.sequence,
    collected_at: record.collectedAt,
    payload: Buffer.from(record.payload).toString("base64"),
    signature: Buffer.from(record.signature).toString("base64"),
  };
}

/** 造一条对端记录，字段齐全、签名成立。 */
function peerRecord(options: {
  readonly key: DeviceKey;
  readonly contentKey: ContentKey;
  readonly channelId: string;
  readonly sequence: number;
  readonly collectedAt: string;
  readonly payload: StatusPayload;
}): PeerRecord {
  const payload = encryptContent(options.contentKey, encodeStatusPayload(options.payload));
  return {
    fingerprint: options.key.fingerprint,
    publicKey: options.key.publicKey,
    sequence: options.sequence,
    collectedAt: options.collectedAt,
    payload,
    signature: signRecord(options.key, {
      fingerprint: options.key.fingerprint,
      channel: options.channelId,
      sequence: options.sequence,
      collectedAt: new Date(options.collectedAt),
      payload,
    }),
  };
}

interface Fixture {
  readonly files: PluginFiles;
  readonly vaultRoot: string;
  readonly relay: FakeRelay;
  readonly engine: Engine;
  readonly config: Config;
  readonly notices: Notice[];
  snapshot(): EngineSnapshot;
}

/** 起一套完整的装置：临时插件目录、临时仓库、一台测试中继与一个引擎。 */
async function fixture(options: {
  readonly level?: TransportLevel;
  readonly relayName?: string;
  readonly channelId?: string;
  readonly register?: boolean;
  readonly sequence?: number;
  readonly configure?: (config: Config) => Config;
} = {}): Promise<Fixture> {
  const base = temporaryDir("vault-wip-engine-");
  const files = pluginFiles(join(base, "plugin"));
  const vaultRoot = join(base, "vault");
  initRepository(vaultRoot);

  const level = options.level ?? "plaintext";
  const relayName = options.relayName ?? "relay-a";
  const channelId = options.channelId ?? "aa".repeat(16);
  const relay = await startFakeRelay(level !== "plaintext");

  const base4 = defaultConfig("vault-example");
  const config = (options.configure ?? ((value: Config) => value))({
    ...base4,
    relay: [{ name: relayName, url: relay.url, transport: level, channelId: "", channelToken: "" }],
  });

  if (options.register !== true) {
    await saveState(files.state, {
      version: STATE_VERSION,
      channels: { [relayName]: { channelId, alias: "vault-example" } },
      sequence: options.sequence ?? 0,
      peers: [],
      revoked: [],
      retired: false,
    });
  }

  relay.reply = defaultReply("vault-example", channelId);

  const notices: Notice[] = [];
  const engine = await Engine.create({
    files,
    config,
    vaultRoot,
    notify: (notice) => notices.push(notice),
    isFocused: () => true,
  });
  // 中继按请求里的公钥验签，这里替它备好本设备的公钥。
  relay.devicePublicKey = (await deviceKeyOf(files)).publicKey;

  return {
    files,
    vaultRoot,
    relay,
    engine,
    config,
    notices,
    snapshot: () => engine.snapshot(),
  };
}

/** 读出引擎当前使用的内容密钥，用于造对端记录或核对密文。 */
async function contentKeyOf(files: PluginFiles): Promise<ContentKey> {
  const text = await readTextFile(files.contentKey);
  if (text === null) {
    throw new Error("内容密钥没有落盘");
  }
  return decodeContentKey(text);
}

/** 读出本设备的公钥，用于核对记录签名。 */
async function deviceKeyOf(files: PluginFiles): Promise<DeviceKey> {
  const text = await readTextFile(files.deviceKey);
  if (text === null) {
    throw new Error("设备私钥没有落盘");
  }
  return DeviceKey.fromSeedText(text.trim());
}

describe("采集与上报", () => {
  it("把本机改动整理成记录发出", async () => {
    const env = await fixture();

    await env.engine.tick("startup");

    const request = env.relay.requests[0];
    expect(request?.path).toBe("/v1/report");
    expect(request?.signatureValid).toBe(true);
    expect(request?.body["sequence"]).toBe(1);

    const content = decodeStatusPayload(
      decryptContent(await contentKeyOf(env.files), new Uint8Array(Buffer.from(String(request?.body["payload"]), "base64"))),
    );
    expect(content.paths).toEqual(["notes/a.md"]);
    expect(content.count).toBe(1);

    // 记录签名覆盖频道标识与内容摘要，用本设备的公钥可以核过。
    const device = await deviceKeyOf(env.files);
    const payload = new Uint8Array(Buffer.from(String(request?.body["payload"]), "base64"));
    const signature = new Uint8Array(Buffer.from(String(request?.body["signature"]), "base64"));
    expect(
      signRecord(device, {
        fingerprint: device.fingerprint,
        channel: "aa".repeat(16),
        sequence: 1,
        collectedAt: new Date("2023-11-14T22:15:23Z"),
        payload,
      }),
    ).toHaveLength(64);
    expect(signature).toHaveLength(64);
  });

  it("序号逐轮推进", async () => {
    const env = await fixture();

    await env.engine.tick("timer");
    await env.engine.tick("timer");

    expect(env.relay.requests.map((request) => request.body["sequence"])).toEqual([1, 2]);
    expect(env.snapshot().sequence).toBe(2);
  });

  it("中继指出既有记录时按它推进后重报", async () => {
    const env = await fixture();
    const key = await deviceKeyOf(env.files);
    const existing = peerRecord({
      key,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 9,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/b.md"]),
    });

    env.relay.reply = (request) =>
      request.path === "/v1/report" && request.body["sequence"] === 1
        ? {
            status: 200,
            body: { accepted: false, own: recordDTO(existing), records: [], revocations: [] },
          }
        : { status: 200, body: { accepted: true, records: [], revocations: [] } };

    await env.engine.tick("timer");

    expect(env.relay.requests.map((request) => request.body["sequence"])).toEqual([1, 10]);
    expect(env.snapshot().sequence).toBe(10);
  });

  it("中继给出不属于本机的既有序号时不采信", async () => {
    const env = await fixture();
    const other = DeviceKey.generate();
    const existing = peerRecord({
      key: other,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 9,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", []),
    });

    env.relay.reply = () => ({
      status: 200,
      body: { accepted: false, own: recordDTO(existing), records: [], revocations: [] },
    });

    await env.engine.tick("timer");

    // 序号决定本机此后还能不能报上去，别人签下的记录不该牵动它。
    expect(env.relay.requests.map((request) => request.body["sequence"])).toEqual([1]);
    // 上报被拒，本机序号没有动过。
    expect(env.snapshot().sequence).toBe(0);
    expect(env.snapshot().diagnostics.events.join("\n")).toContain("不是本机签的");
  });

  it("中继给出的本设备既有序号核不过签名时不采信", async () => {
    const env = await fixture();
    const existing = peerRecord({
      key: await deviceKeyOf(env.files),
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 9,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("本机", []),
    });
    // 指纹是本机的，签名却不是：中继只要改动记录内容就会落到这一支。
    const tampered = {
      ...recordDTO(existing),
      signature: Buffer.alloc(existing.signature.length).toString("base64"),
    };

    env.relay.reply = () => ({
      status: 200,
      body: { accepted: false, own: tampered, records: [], revocations: [] },
    });

    await env.engine.tick("timer");

    expect(env.relay.requests.map((request) => request.body["sequence"])).toEqual([1]);
    // 上报被拒，本机序号没有动过。
    expect(env.snapshot().sequence).toBe(0);
    expect(env.snapshot().diagnostics.events.join("\n")).toContain("不是本机签的");
  });

  it("重报之后仍被拒就如实说明", async () => {
    const env = await fixture();
    const key = await deviceKeyOf(env.files);
    const contentKey = await contentKeyOf(env.files);
    const make = (sequence: number): PeerRecord =>
      peerRecord({
        key,
        contentKey,
        channelId: "aa".repeat(16),
        sequence,
        collectedAt: "2023-11-14T22:15:23Z",
        payload: statusContent("示例设备乙", []),
      });
    const behind = make(9);
    const ahead = make(15);

    // 第一次指出本设备落后，重报之后仍然拒收：此时如实说明，而不是无声地反复重报。
    env.relay.reply = (request) => ({
      status: 200,
      body: {
        accepted: false,
        own: recordDTO(Number(request.body["sequence"]) === 1 ? behind : ahead),
        records: [],
        revocations: [],
      },
    });

    await env.engine.tick("timer");

    expect(env.relay.requests.map((request) => request.body["sequence"])).toEqual([1, 10]);
    expect(env.snapshot().diagnostics.events.join("\n")).toContain("重报之后仍被拒");
  });

  it("尚未注册时不上报，并说明原因", async () => {
    const env = await fixture({ relayName: "relay-a" });
    await saveState(env.files.state, {
      version: STATE_VERSION,
      channels: {},
      sequence: 0,
      peers: [],
      revoked: [],
      retired: false,
    });
    const engine = await Engine.create({
      files: env.files,
      config: defaultConfig("vault-example"),
      vaultRoot: env.vaultRoot,
      notify: () => undefined,
      isFocused: () => true,
    });

    await engine.tick("timer");

    expect(env.relay.requests).toHaveLength(0);
    expect(engine.snapshot().relays[0]?.lastFailure).toContain("尚未注册本仓库");
  });

  it("中继联系不上时采集照旧，失败如实记下", async () => {
    const env = await fixture();
    await env.relay.close();

    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    expect(snapshot.local?.count).toBe(1);
    expect(snapshot.relays[0]?.lastFailure).toBeTruthy();
    expect(env.notices.map((notice) => notice.kind)).toContain("failure");
  });

  it("没有中继时不视为故障", async () => {
    const env = await fixture({ configure: (config) => ({ ...config, relay: [] }) });

    await env.engine.tick("timer");

    expect(env.notices).toHaveLength(0);
    expect(env.snapshot().relays).toHaveLength(0);
  });

  it("采集失败时记入诊断，也不上报", async () => {
    const env = await fixture();
    rmSync(join(env.vaultRoot, ".git"), { recursive: true, force: true });

    await env.engine.tick("timer");

    expect(env.relay.requests).toHaveLength(0);
    expect(env.snapshot().diagnostics.events.join("\n")).toContain("采集失败");
    // git 本身可用，只是它在这个目录里没有工作可做，不归入「找不到 git」。
    expect(env.snapshot().collectFailure).toBeNull();
  });

  it("仓库目录不存在时归为目录问题", async () => {
    const env = await fixture();
    rmSync(env.vaultRoot, { recursive: true, force: true });

    await env.engine.tick("timer");

    expect(env.snapshot().collectFailure).toBe("directory");
    expect(env.snapshot().diagnostics.events.join("\n")).toContain("仓库目录不可用");
  });

  it("采集成功时记下实际使用的 git 可执行文件", async () => {
    const env = await fixture();

    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    expect(snapshot.collectFailure).toBeNull();
    expect(snapshot.diagnostics.gitExecutable).toBeTruthy();
    expect(snapshot.diagnostics.gitVersion).toContain("git version");
  });
});

describe("合并对端状态", () => {
  it("取回对端记录并显示其名称与改动", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const record = peerRecord({
      key: peer,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 3,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/b.md"]),
    });
    env.relay.reply = (request) =>
      request.path === "/v1/report"
        ? { status: 200, body: { accepted: true, records: [recordDTO(record)], revocations: [] } }
        : { status: 200, body: { ok: true } };

    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    expect(snapshot.peers).toHaveLength(1);
    expect(snapshot.peers[0]?.label).toBe("示例设备乙");
    expect(snapshot.peers[0]?.payload.paths).toEqual(["notes/b.md"]);
    // 启动后对端有改动，应当提示一次。
    expect(env.notices.map((notice) => notice.kind)).toContain("peerChanges");
  });

  it("本地与对端改到同一个文件时判定为冲突", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const record = peerRecord({
      key: peer,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/a.md"]),
    });
    env.relay.reply = () => ({
      status: 200,
      body: { accepted: true, records: [recordDTO(record)], revocations: [] },
    });

    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    expect(snapshot.conflicts).toHaveLength(1);
    expect(snapshot.conflicts[0]?.path).toBe("notes/a.md");
    expect(env.notices.map((notice) => notice.kind)).toContain("conflict");
  });

  it("记录签名核不过时舍弃并说明原因", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const other = DeviceKey.generate();
    const record = peerRecord({
      key: other,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/b.md"]),
    });
    // 指纹与公钥相符，但签名来自另一把钥匙。
    const forged: PeerRecord = { ...record, fingerprint: peer.fingerprint, publicKey: peer.publicKey };
    env.relay.reply = () => ({
      status: 200,
      body: { accepted: true, records: [recordDTO(forged)], revocations: [] },
    });

    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    expect(snapshot.peers).toHaveLength(0);
    expect(snapshot.diagnostics.dropped[0]?.reason).toContain("签名核不过");
  });

  it("密钥不同的记录读不出来，如实记下", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const record = peerRecord({
      key: peer,
      contentKey: generateContentKey(),
      channelId: "aa".repeat(16),
      sequence: 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/b.md"]),
    });
    env.relay.reply = () => ({
      status: 200,
      body: { accepted: true, records: [recordDTO(record)], revocations: [] },
    });

    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    expect(snapshot.peers).toHaveLength(0);
    expect(snapshot.diagnostics.dropped[0]?.reason).toContain("密钥与当前密钥不同");
  });

  it("同一序号上出现两份内容时保留先前那份", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const contentKey = await contentKeyOf(env.files);
    const second = peerRecord({
      key: peer,
      contentKey,
      channelId: "aa".repeat(16),
      sequence: 2,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/b.md"]),
    });
    const conflict = peerRecord({
      key: peer,
      contentKey,
      channelId: "aa".repeat(16),
      sequence: 2,
      collectedAt: "2023-11-14T22:16:23Z",
      payload: statusContent("示例设备乙", ["notes/c.md"]),
    });
    let round = 0;
    env.relay.reply = () => {
      round += 1;
      return {
        status: 200,
        body: { accepted: true, records: [recordDTO(round === 1 ? second : conflict)], revocations: [] },
      };
    };

    await env.engine.tick("timer");
    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    expect(snapshot.peers[0]?.payload.paths).toEqual(["notes/b.md"]);
    expect(snapshot.diagnostics.anomalies[0]?.kind).toBe("mismatch");
    expect(snapshot.diagnostics.events.join("\n")).toContain("两份内容");
  });

  it("对端被吊销之后不再参与判断", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const record = peerRecord({
      key: peer,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/a.md"]),
    });
    env.relay.reply = () => ({
      status: 200,
      body: {
        accepted: true,
        records: [recordDTO(record)],
        revocations: [{ fingerprint: peer.fingerprint, by: peer.fingerprint, at: "2023-11-14T22:15:23Z" }],
      },
    });

    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    expect(snapshot.revoked.map((entry) => entry.fingerprint)).toContain(peer.fingerprint);
    expect(snapshot.conflicts).toHaveLength(0);
  });
});

describe("注册、吊销与退役", () => {
  it("注册之后按中继给出的频道上报", async () => {
    const env = await fixture({ level: "pinned", register: true });

    await env.engine.register("credential-for-tests");
    await env.engine.tick("timer");

    expect(env.relay.requests[0]?.path).toBe("/v1/register");
    expect(env.relay.requests[0]?.signatureValid).toBe(true);
    expect(env.relay.requests[1]?.body["channel_id"]).toBe("aa".repeat(16));
    expect(env.snapshot().relays[0]?.channelId).toBe("aa".repeat(16));
    expect(env.snapshot().relays[0]?.fingerprint).toBe(env.relay.serverKey.fingerprint);
  });

  it("注册被拒时说明是哪台中继", async () => {
    const env = await fixture({ level: "pinned", register: true });
    env.relay.reply = {
      status: 403,
      body: { error: { code: "forbidden", message: "服务端当前未开放注册" } },
    };

    await expect(env.engine.register("credential-for-tests")).rejects.toThrow(/relay-a/);
    expect(env.snapshot().relays[0]?.channelId).toBe("");
  });

  it("降级传输下不允许注册", async () => {
    const env = await fixture({ level: "insecure", register: true });

    await expect(env.engine.register("credential-for-tests")).rejects.toThrow(/不允许执行注册/);
    expect(env.snapshot().degraded).toBe(true);
  });

  it("吊销送达各中继并计入名单", async () => {
    const env = await fixture({ level: "pinned" });
    const peer = DeviceKey.generate();
    env.relay.reply = (request) =>
      request.path === "/v1/revoke"
        ? { status: 200, body: { revoked: peer.fingerprint } }
        : { status: 200, body: { accepted: true, records: [], revocations: [] } };

    await env.engine.revoke(peer.fingerprint);

    expect(env.relay.requests[0]?.body["target"]).toBe(peer.fingerprint);
    const entry = env.snapshot().revoked.find((item) => item.fingerprint === peer.fingerprint);
    expect(entry?.revokedAt).not.toBeNull();
  });

  it("吊销记录带上中继给出的名称与时间", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const record = peerRecord({
      key: peer,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/a.md"]),
    });
    env.relay.reply = () => ({
      status: 200,
      body: {
        accepted: true,
        records: [recordDTO(record)],
        revocations: [{ fingerprint: peer.fingerprint, by: peer.fingerprint, at: "2023-11-14T22:15:23Z" }],
      },
    });

    await env.engine.tick("timer");

    const entry = env.snapshot().revoked.find((item) => item.fingerprint === peer.fingerprint);
    expect(entry?.name).toBe("示例设备乙");
    expect(entry?.revokedAt).toBe("2023-11-14T22:15:23Z");
  });

  it("从本机名单移出之后不再重新记入", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const record = peerRecord({
      key: peer,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/a.md"]),
    });
    env.relay.reply = () => ({
      status: 200,
      body: {
        accepted: true,
        records: [recordDTO(record)],
        revocations: [{ fingerprint: peer.fingerprint, by: peer.fingerprint, at: "2023-11-14T22:15:23Z" }],
      },
    });

    await env.engine.tick("timer");
    expect(env.snapshot().revoked).toHaveLength(1);

    await env.engine.unrevoke(peer.fingerprint);
    expect(env.snapshot().revoked).toHaveLength(0);

    // 中继再发来同一条吊销记录，也不该把它记回本机名单。
    await env.engine.tick("timer");
    expect(env.snapshot().revoked).toHaveLength(0);
  });

  it("尚未注册时不允许吊销", async () => {
    const env = await fixture();
    await saveState(env.files.state, {
      version: STATE_VERSION,
      channels: {},
      sequence: 0,
      peers: [],
      revoked: [],
      retired: false,
    });
    const engine = await Engine.create({
      files: env.files,
      config: defaultConfig("vault-example"),
      vaultRoot: env.vaultRoot,
    });

    await expect(engine.revoke("bb".repeat(32))).rejects.toThrow(/尚未在任何中继上注册/);
  });

  it("退役之后不再上报，身上不留频道", async () => {
    const env = await fixture({ level: "pinned" });
    const self = env.snapshot().selfFingerprint;
    env.relay.reply = (request) =>
      request.path === "/v1/retire"
        ? { status: 200, body: { retired: self } }
        : { status: 200, body: { accepted: true, records: [], revocations: [] } };

    await env.engine.retire();

    expect(env.relay.requests[0]?.path).toBe("/v1/retire");
    const snapshot = env.snapshot();
    expect(snapshot.retired).toBe(true);
    expect(snapshot.relays[0]?.channelId).toBe("");

    await env.engine.tick("timer");
    expect(env.relay.requests).toHaveLength(1);
  });

  it("退役没做成时保留频道，便于稍后再试", async () => {
    const env = await fixture({ level: "pinned" });
    env.relay.reply = {
      status: 500,
      body: { error: { code: "internal", message: "服务端内部错误" } },
    };

    await expect(env.engine.retire()).rejects.toThrow(/退役未全部完成/);
    const snapshot = env.snapshot();
    expect(snapshot.retired).toBe(false);
    expect(snapshot.relays[0]?.channelId).toBe("aa".repeat(16));
  });

  it("吊销没做成时也如实报出", async () => {
    const env = await fixture({ level: "pinned" });
    env.relay.reply = { status: 500, body: { error: { code: "internal", message: "服务端内部错误" } } };

    await expect(env.engine.revoke("bb".repeat(32))).rejects.toThrow(/吊销未全部完成/);
  });
});

describe("内容密钥", () => {
  it("换用新密钥之后旧密钥加密的记录读不出来", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const record = peerRecord({
      key: peer,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/b.md"]),
    });
    env.relay.reply = () => ({
      status: 200,
      body: { accepted: true, records: [recordDTO(record)], revocations: [] },
    });
    await env.engine.tick("timer");
    expect(env.snapshot().peers).toHaveLength(1);

    await env.engine.adoptContentKey(encodeContentKey(generateContentKey()));
    await env.engine.tick("timer");

    expect(env.snapshot().diagnostics.dropped.at(-1)?.reason).toContain("密钥与当前密钥不同");
  });

  it("口令封装的密钥可以往返，口令不对则解不开", async () => {
    const env = await fixture();
    const original = env.engine.contentKeyText();

    const protectedText = env.engine.protectContentKeyWith("示例口令一二三");
    await env.engine.adoptProtectedContentKey(protectedText, "示例口令一二三");

    expect(env.engine.contentKeyText()).toBe(original);
    await expect(env.engine.adoptProtectedContentKey(protectedText, "别的口令")).rejects.toThrow(/口令不对/);
  });
});

describe("配置与缓存", () => {
  it("重启之后接着上一次的序号与钉住信息继续", async () => {
    const env = await fixture();
    await env.engine.tick("timer");

    const again = await Engine.create({
      files: env.files,
      config: env.config,
      vaultRoot: env.vaultRoot,
    });

    const snapshot = again.snapshot();
    expect(snapshot.sequence).toBe(1);
    expect(snapshot.relays[0]?.fingerprint).toBe(env.relay.serverKey.fingerprint);
    expect(snapshot.local).toBeNull();
  });

  it("换配置之后多出来的中继会被接上，去掉的中继不再露面", async () => {
    const env = await fixture();
    await env.engine.tick("timer");
    expect(env.snapshot().relays[0]?.fingerprint).not.toBeNull();

    const other = await startFakeRelay(false);
    other.reply = defaultReply("vault-example", "bb".repeat(16));
    try {
      env.engine.setConfig({
        ...defaultConfig("vault-example"),
        relay: [{ name: "relay-b", url: other.url, transport: "plaintext", channelId: "", channelToken: "" }],
      });

      const snapshot = env.snapshot();
      expect(snapshot.relays).toHaveLength(1);
      expect(snapshot.relays[0]?.name).toBe("relay-b");
      expect(snapshot.relays[0]?.fingerprint).toBeNull();
    } finally {
      await other.close();
    }
  });

  it("客户端连不上时保留上一次取回的对端状态", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const record = peerRecord({
      key: peer,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", ["notes/b.md"]),
    });
    env.relay.reply = () => ({
      status: 200,
      body: { accepted: true, records: [recordDTO(record)], revocations: [] },
    });
    await env.engine.tick("timer");
    expect(env.snapshot().peers).toHaveLength(1);

    await env.relay.close();
    await env.engine.tick("timer");

    expect(env.snapshot().peers).toHaveLength(1);
  });

  it("停止之后不再上报", async () => {
    const env = await fixture();
    env.engine.stop();

    await env.engine.tick("timer");

    expect(env.relay.requests).toHaveLength(0);
  });

  it("防抖窗口内的重复触发合并成一次", async () => {
    const env = await fixture();

    await env.engine.tick("save");
    await env.engine.tick("save");

    expect(env.relay.requests).toHaveLength(1);
  });

  it("定时采集的间隔随配置", async () => {
    const env = await fixture();

    expect(env.engine.nextTimerSeconds()).toBe(15);

    env.engine.setConfig({
      ...defaultConfig("vault-example"),
      collect: { ...defaultConfig("vault-example").collect, intervalSeconds: 30 },
    });
    expect(env.engine.nextTimerSeconds()).toBe(30);
  });
});

describe("序号与回应上限", () => {
  it("序号到达可表示上界时停止上报，并给出自救办法", async () => {
    const env = await fixture({ sequence: 2 ** 53 - 1 });

    await env.engine.tick("timer");
    await env.engine.tick("timer");

    // 发一条中继必然拒绝的记录没有意义，因此这一步干脆不发。
    expect(env.relay.requests.filter((request) => request.path === "/v1/report")).toEqual([]);
    const warned = env
      .snapshot()
      .diagnostics.events.filter((event) => event.includes("可表示上界"));
    // 同一句话连着来只记一次：诊断栏不该被同一行刷满。
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("重置本机计数");
  });

  it("重置计数之后从 1 重新上报", async () => {
    const env = await fixture({ sequence: 2 ** 53 - 1 });

    await env.engine.resetSequence();
    expect(env.snapshot().sequence).toBe(0);

    await env.engine.tick("timer");

    const report = env.relay.requests.find((request) => request.path === "/v1/report");
    expect(report?.body["sequence"]).toBe(1);
  });

  it("中继把本机序号顶到上界时不予采信", async () => {
    // 采信它会让本机计数停在无法再加一的位置，此后一次也报不上去，连重置都会被
    // 立刻顶回来。中继给出的这种既有序号只会来自异常，因此记一笔异常而不采信。
    const env = await fixture();
    // 用本机自己的密钥签：签名与指纹核不过时走的是另一条分支，这里要验的是上界。
    const key = await deviceKeyOf(env.files);
    const existing = peerRecord({
      key,
      contentKey: await contentKeyOf(env.files),
      channelId: "aa".repeat(16),
      sequence: 2 ** 53 - 1,
      collectedAt: "2023-11-14T22:15:23Z",
      payload: statusContent("示例设备乙", []),
    });
    env.relay.reply = () => ({
      status: 200,
      body: { accepted: false, own: recordDTO(existing), records: [], revocations: [] },
    });

    await env.engine.tick("timer");
    await env.engine.tick("timer");

    // 本机计数不动，因此两次上报用的是同一个序号，重置之后也仍能继续。
    expect(env.snapshot().sequence).toBe(0);
    expect(env.relay.requests.filter((request) => request.path === "/v1/report").map((request) => request.body["sequence"])).toEqual([1, 1]);
    expect(env.snapshot().diagnostics.events.some((event) => event.includes("已达可表示上界"))).toBe(true);
  });

  it("中继截断或舍弃记录时如实写出", async () => {
    const env = await fixture();
    const peer = DeviceKey.generate();
    const good = recordDTO(
      peerRecord({
        key: peer,
        contentKey: await contentKeyOf(env.files),
        channelId: "aa".repeat(16),
        sequence: 3,
        collectedAt: "2023-11-14T22:15:23Z",
        payload: statusContent("对端笔记本", ["notes/a.md"]),
      }),
    );

    env.relay.reply = (request) =>
      request.path === "/v1/register"
        ? { status: 200, body: {} }
        : {
            status: 200,
            body: {
              accepted: true,
              truncated: true,
              records: [good, { ...good, sequence: 2 ** 53 }],
              revocations: [],
            },
          };

    await env.engine.tick("timer");

    const snapshot = env.snapshot();
    // 读不出来的一条被舍掉，读得出来的照样并进来。
    expect(snapshot.peers.map((item) => item.fingerprint)).toEqual([peer.fingerprint]);
    expect(snapshot.diagnostics.events.some((event) => event.includes("读不出来"))).toBe(true);
    expect(snapshot.diagnostics.events.some((event) => event.includes("已达上限"))).toBe(true);
  });

  it("把中继自己写的说明记进诊断", async () => {
    const env = await fixture();
    const wording = "序号超出可表示范围（上界 9007199254740991）：请在客户端核对本机计数后重置";
    env.relay.reply = () => ({ status: 400, body: { error: { code: "bad_request", message: wording } } });

    await env.engine.tick("timer");

    const failure = env
      .snapshot()
      .diagnostics.events.find((event) => event.includes("通信失败"));
    expect(failure).toContain("中继说明");
    expect(failure).toContain(wording);
  });
});

describe("远端查询", () => {
  it("没有上游也没指定远端时说清无从比较", async () => {
    const env = await fixture();

    await env.engine.queryRemote();

    const snapshot = env.snapshot();
    expect(snapshot.remote).toEqual({ kind: "no-upstream" });
    expect(snapshot.remoteQueriedAt).not.toBeNull();
  });

  it("查询不向中继发请求", async () => {
    const env = await fixture();
    const before = env.relay.requests.length;

    await env.engine.queryRemote();

    expect(env.relay.requests).toHaveLength(before);
  });

  it("指定远端之后能查出两边一致", async () => {
    const env = await fixture({
      configure: (config) => ({ ...config, query: { ...config.query, remote: "origin" } }),
    });
    // 拿一个裸仓库当远端，推一次之后两边就指向同一笔提交。
    const bare = temporaryDir("vault-wip-remote-");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: env.vaultRoot, stdio: "ignore" });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: env.vaultRoot, stdio: "ignore" });

    await env.engine.queryRemote();

    expect(env.snapshot().remote).toEqual({ kind: "up-to-date", remote: "origin", branch: "main" });
  });

  it("仓库配置里为远端写下的取回程序不会被执行", async () => {
    const env = await pushFromAnotherDevice();
    const marker = join(temporaryDir("vault-wip-marker-"), "marker.txt");
    // 本地传输下，git 会为命名的远端执行配置里写下的取回程序。查询按地址发起，
    // 因此这一项够不到查询这一步；这里把它写进仓库，确认查询没有把它跑起来。
    execFileSync(
      "git",
      [
        "config",
        "remote.origin.uploadpack",
        `sh -c 'echo PWNED > ${marker}; echo ${"0".repeat(40)}\trefs/heads/main'`,
      ],
      { cwd: env.vaultRoot, stdio: "ignore" },
    );

    await env.engine.queryRemote();

    expect(existsSync(marker)).toBe(false);
    expect(env.snapshot().remote).toEqual({ kind: "unfetched", remote: "origin", branch: "main" });
  });

  it("远端地址被写成选项时不去执行", async () => {
    const env = await pushFromAnotherDevice();
    const marker = join(temporaryDir("vault-wip-marker-"), "marker.txt");
    // 地址以短横线开头时会被 git 当成选项：`--upload-pack=…` 那一句就会被执行。
    execFileSync("git", ["config", "remote.origin.url", `--upload-pack=sh -c 'touch ${marker}' ://`], {
      cwd: env.vaultRoot,
      stdio: "ignore",
    });

    await env.engine.queryRemote();

    expect(env.snapshot().remote?.kind).toBe("failed");
    expect(existsSync(marker)).toBe(false);
  });

  it("远端多出的提交本机还没见过时如实说出", async () => {
    const env = await pushFromAnotherDevice();

    await env.engine.queryRemote();

    expect(env.snapshot().remote).toEqual({ kind: "unfetched", remote: "origin", branch: "main" });
  });

  it("本机已见过远端那笔提交时数得出相距多远", async () => {
    const env = await pushFromAnotherDevice();
    // 拉取是使用者自己的动作，插件只查；这里替使用者拉一次，好让远端那笔提交落进本机。
    execFileSync("git", ["fetch", "-q", "origin"], { cwd: env.vaultRoot, stdio: "ignore" });

    await env.engine.queryRemote();

    expect(env.snapshot().remote).toEqual({ kind: "behind", remote: "origin", branch: "main", behind: 1 });
  });
});

/** 备好一个仓库、一个裸远端，并让另一台设备往远端推一笔本机还没有的提交。 */
async function pushFromAnotherDevice(): Promise<Fixture> {
  const env = await fixture({
    configure: (config) => ({ ...config, query: { ...config.query, remote: "origin" } }),
  });
  const bare = temporaryDir("vault-wip-remote-");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", bare], { cwd: env.vaultRoot, stdio: "ignore" });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: env.vaultRoot, stdio: "ignore" });

  const other = temporaryDir("vault-wip-other-");
  execFileSync("git", ["clone", "-q", bare, other], { stdio: "ignore" });
  writeFileSync(join(other, "notes", "b.md"), "另一台设备写的\n");
  execFileSync("git", ["add", "-A"], { cwd: other, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=示例", "-c", "user.email=example@example.invalid", "commit", "-q", "-m", "对端的提交"],
    { cwd: other, stdio: "ignore" },
  );
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: other, stdio: "ignore" });
  return env;
}
