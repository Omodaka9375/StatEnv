// tests/ratatui.test.js — end-to-end: the PUBLISHED RatatUI cfAdapter
// (imported from npm, not a simulation) against the self-host publish
// endpoint. This is the contract both sides ship.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../src/serve.js';
import { cfAdapter, CommitConflict } from '@omodaka/ratat-ui';

describe('RatatUI cfAdapter <-> StatEnv publish (end to end)', () => {
  let server;
  let port;
  let editorA;
  let editorB;

  beforeAll(async () => {
    process.env.STATENV_KV_DB = join(mkdtempSync(join(tmpdir(), 'statenv-ratatui-')), 'kv.db');
    process.env.DEMO_PUBLISH_TOKEN = 'e2e-publish-token';

    const config = {
      demo: {
        origins: ['https://demo.test'],
        publish: 'DEMO_PUBLISH_TOKEN',
        apis: {},
      },
    };
    server = start({ port: 0, config });
    await new Promise((resolve) => server.on('listening', resolve));
    port = server.address().port;

    // Browsers send Origin on every cross-origin fetch; Node does not.
    // cfAdapter accepts a fetchImpl, so we emulate the browser exactly.
    const withOrigin = (url, init = {}) =>
      fetch(url, { ...init, headers: { ...init.headers, Origin: 'https://demo.test' } });

    // Two independent editors, as on two people's browsers.
    const makeEditor = () =>
      cfAdapter(`http://127.0.0.1:${port}/demo/publish/page`, {
        token: 'e2e-publish-token',
        fetchImpl: withOrigin,
      });
    editorA = makeEditor();
    editorB = makeEditor();
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('persists, loads, conflicts, and rebases', async () => {
    // A creates the first version (no stored version yet)
    const first = await editorA.persist(
      { title: 'Hello', blocks: [{ id: 1, text: 'Intro' }] },
      { version: null, label: 'a' }
    );
    expect(first.version).toEqual(expect.any(String));

    // Both editors load the same state
    const a = await editorA.load();
    const b = await editorB.load();
    expect(a).toEqual({
      snapshot: { title: 'Hello', blocks: [{ id: 1, text: 'Intro' }] },
      version: first.version,
    });
    expect(b).toEqual(a);

    // B publishes first
    const bWin = await editorB.persist(
      { title: 'Hello from B' },
      { version: b.version, label: 'b' }
    );
    expect(bWin.version).not.toBe(first.version);

    // A is stale -> CommitConflict carries the current state for rebasing
    let conflict;
    try {
      await editorA.persist({ title: 'Hello from A' }, { version: a.version, label: 'a' });
    } catch (e) {
      conflict = e;
    }
    expect(conflict).toBeInstanceOf(CommitConflict);
    expect(conflict.serverSnapshot).toEqual({ title: 'Hello from B' });
    expect(conflict.serverVersion).toBe(bWin.version);

    // A rebases on the server state and its save lands
    const rebased = await editorA.persist(
      { title: 'Hello from A', basedOn: 'B' },
      { version: conflict.serverVersion, label: 'a' }
    );
    expect((await editorA.load()).snapshot).toEqual({ title: 'Hello from A', basedOn: 'B' });
    expect(rebased.version).not.toBe(bWin.version);
  });

  it('treats a fresh page (404) as empty for load()', async () => {
    const fresh = cfAdapter(`http://127.0.0.1:${port}/demo/publish/never-published`, {
      token: 'e2e-publish-token',
      fetchImpl: (url, init = {}) =>
        fetch(url, { ...init, headers: { ...init.headers, Origin: 'https://demo.test' } }),
    });
    await expect(fresh.load()).resolves.toBe(null);
  });

  it('rejects a wrong token with Unauthorized (no silent overwrite)', async () => {
    const impostor = cfAdapter(`http://127.0.0.1:${port}/demo/publish/page`, {
      token: 'wrong-token',
      fetchImpl: (url, init = {}) =>
        fetch(url, { ...init, headers: { ...init.headers, Origin: 'https://demo.test' } }),
    });
    await expect(
      impostor.persist({ hacked: true }, { version: null, label: 'x' })
    ).rejects.toThrow();
    // real editor still sees its own content, untouched
    expect((await editorA.load()).snapshot.basedOn).toBe('B');
  });
});
