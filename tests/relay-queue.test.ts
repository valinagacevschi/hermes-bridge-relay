// Generated from expo-hermes; edit the private source, not this mirror.
import { describe, expect, it } from "vitest";

import { allocateAndInsert, computeGap, evictInboundBeyondCap } from "@/lib/relay-queue";

describe("relay sequence allocation", () => {
  it("allocates above the eviction floor after the retained queue is emptied", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.function("GREATEST", (a, b) => Math.max(Number(a), Number(b)));
    sqlite.exec(`CREATE TABLE profiles (id TEXT, messages_floor_seq INTEGER);
      CREATE TABLE messages (profile_id TEXT, seq INTEGER, msg_id TEXT, sealed_frame TEXT);
      INSERT INTO profiles VALUES ('p1', 100);`);
    const client = {
      query: async (sql: string, params: SQLInputValue[] = []) => {
        if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
        const bindings = Object.fromEntries(params.map((value, index) => [`$${index + 1}`, value]));
        return { rows: sqlite.prepare(sql).all(bindings) };
      },
    };
    try {
      const first = await allocateAndInsert(client as never, {
        queue: "messages",
        profileId: "p1",
        msgId: "m1",
        sealedFrame: "test",
      });
      expect(first).toEqual({ seq: 101, isNew: true });
      const duplicate = await allocateAndInsert(client as never, {
        queue: "messages",
        profileId: "p1",
        msgId: "m1",
        sealedFrame: "test",
      });
      expect(duplicate).toEqual({ seq: 101, isNew: false });
      sqlite.exec("DELETE FROM messages; UPDATE profiles SET messages_floor_seq = 101;");
      const next = await allocateAndInsert(client as never, {
        queue: "messages",
        profileId: "p1",
        msgId: "m2",
        sealedFrame: "test",
      });
      expect(next.seq).toBe(102);
    } finally {
      sqlite.close();
    }
  });
});

describe("inbound queue eviction", () => {
  function makeClient(sqlite: DatabaseSync) {
    return {
      query: async (sql: string, params: SQLInputValue[] = []) => {
        const bindings = Object.fromEntries(params.map((value, index) => [`$${index + 1}`, value]));
        if (/^\s*DELETE/i.test(sql)) {
          const result = sqlite.prepare(sql).run(bindings);
          return { rows: [], rowCount: Number(result.changes) };
        }
        return { rows: sqlite.prepare(sql).all(bindings) };
      },
    };
  }

  it("keeps exactly cap rows and drops the oldest inbound messages", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`CREATE TABLE inbound_messages (
        profile_id TEXT, seq INTEGER, msg_id TEXT, sealed_frame TEXT
      );
      INSERT INTO inbound_messages VALUES
        ('p1', 1, 'm1', 'f1'), ('p1', 2, 'm2', 'f2'),
        ('p1', 3, 'm3', 'f3'), ('p1', 4, 'm4', 'f4'),
        ('p2', 1, 'p2m1', 'p2f1');`);
    try {
      const client = makeClient(sqlite);
      const evicted = await evictInboundBeyondCap(client as never, "p1", 3);
      expect(evicted).toBe(1);
      expect(
        sqlite
          .prepare("SELECT seq FROM inbound_messages WHERE profile_id = 'p1' ORDER BY seq")
          .all()
      ).toEqual([{ seq: 2 }, { seq: 3 }, { seq: 4 }]);
      expect(
        sqlite
          .prepare("SELECT COUNT(*) AS count FROM inbound_messages WHERE profile_id = 'p2'")
          .get()
      ).toEqual({ count: 1 });
    } finally {
      sqlite.close();
    }
  });

  it("leaves an inbound queue at or below the cap untouched", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`CREATE TABLE inbound_messages (
        profile_id TEXT, seq INTEGER, msg_id TEXT, sealed_frame TEXT
      );
      INSERT INTO inbound_messages VALUES
        ('p1', 1, 'm1', 'f1'), ('p1', 2, 'm2', 'f2'), ('p1', 3, 'm3', 'f3');`);
    try {
      const client = makeClient(sqlite);
      const evicted = await evictInboundBeyondCap(client as never, "p1", 3);
      expect(evicted).toBe(0);
      expect(
        sqlite
          .prepare("SELECT COUNT(*) AS count FROM inbound_messages WHERE profile_id = 'p1'")
          .get()
      ).toEqual({
        count: 3,
      });
    } finally {
      sqlite.close();
    }
  });
});

describe("computeGap", () => {
  it("never gaps on a first-ever sync (since = 0)", () => {
    expect(computeGap(0, 500)).toBe(false);
  });

  it("never gaps when since is at or ahead of the floor", () => {
    expect(computeGap(500, 500)).toBe(false);
    expect(computeGap(600, 500)).toBe(false);
  });

  it("gaps when since has fallen behind the floor", () => {
    expect(computeGap(100, 500)).toBe(true);
  });
});
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
