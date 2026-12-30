import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { mock } from "node:test";

// Exercises the real read paths (getMenu, /api/health) and write paths (the two
// calendar syncs) to prove the Sanity token cleanup: reads go out anonymously
// against the published perspective, and write paths never fall back to the
// retired read token. @sanity/client is replaced with a recording fake so no
// network calls are made.

const clientConfigs = [];
let fetchResult = [];

mock.module("@sanity/client", {
  exports: {
    createClient(config) {
      clientConfigs.push(config);
      return { fetch: async () => fetchResult };
    },
  },
});

// lib/menu.ts imports its fallback JSON without an import attribute (fine
// under the Next bundler, rejected by plain Node), so supply the attribute.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (result.url.endsWith(".json")) {
      return { ...result, importAttributes: { type: "json" } };
    }
    return result;
  },
});

const { getMenu } = await import("../lib/menu.ts");
const { GET: health } = await import("../app/api/health/route.ts");
const { syncHailStateSports } = await import("../lib/sports-sync.ts");
const { syncStarkvilleMainStreetEvents } = await import(
  "../lib/community-events-sync.ts"
);

function withEnv(env, fn) {
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const readEnv = {
  NEXT_PUBLIC_SANITY_PROJECT_ID: "testproj",
  // Even if a stale read token lingers in an environment, reads must ignore it.
  SANITY_API_READ_TOKEN: "stale-read-token",
};

test("getMenu reads published menu items anonymously", async () => {
  clientConfigs.length = 0;
  fetchResult = [
    { _id: "a", name: "Crawfish", description: "Boiled", category: "Seafood" },
  ];
  const menu = await withEnv(readEnv, () => getMenu());
  assert.deepEqual(menu.map((item) => item.name), ["Crawfish"]);
  assert.equal(clientConfigs.length, 1);
  assert.equal(clientConfigs[0].perspective, "published");
  assert.equal(clientConfigs[0].token, undefined);
});

test("health endpoint reads sync status anonymously from published docs", async () => {
  clientConfigs.length = 0;
  fetchResult = {
    status: "success",
    lastSuccessfulAt: new Date().toISOString(),
    sportsCount: 4,
    communityCount: 2,
  };
  const response = await withEnv(readEnv, () => health());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.healthy, true);
  assert.equal(body.sportsCount, 4);
  assert.equal(clientConfigs[0].perspective, "published");
  assert.equal(clientConfigs[0].token, undefined);
});

for (const [name, sync] of [
  ["sports sync", syncHailStateSports],
  ["community events sync", syncStarkvilleMainStreetEvents],
]) {
  test(`${name} refuses to run with only the read token set`, async () => {
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch should not be called");
    });
    try {
      await withEnv(
        { ...readEnv, SANITY_API_WRITE_TOKEN: undefined },
        async () => {
          await assert.rejects(sync(), /write-capable API token/);
        },
      );
      assert.equal(fetchMock.mock.callCount(), 0);
    } finally {
      fetchMock.mock.restore();
    }
  });
}
