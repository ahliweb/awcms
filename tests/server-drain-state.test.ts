/**
 * What the two bundles of a built server share: the announcement that the drain
 * has started, and the database pools the drain has to close. A second copy of
 * a module stands in for the second bundle.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  announceDrain,
  isDraining,
  onDrain,
  resetDrainStateForTests
} from "../src/lib/server/drain-state";

const COPY = "?second-bundle";

afterEach(() => resetDrainStateForTests());

describe("drain state", () => {
  test("a listener of one copy hears the announcement of another", async () => {
    const copy = (await import(
      `../src/lib/server/drain-state${COPY}`
    )) as typeof import("../src/lib/server/drain-state");
    let heard = 0;
    copy.onDrain(() => heard++);

    announceDrain();
    announceDrain();

    expect(heard).toBe(1);
    expect(copy.isDraining()).toBe(true);
  });

  test("a listener added during the drain is called at once; a removed one never", () => {
    let removed = 0;
    onDrain(() => removed++)();

    expect(isDraining()).toBe(false);
    announceDrain();

    let late = 0;
    onDrain(() => late++);

    expect([removed, late]).toEqual([0, 1]);
  });
});

test("closing the database clients closes the pool another copy opened", async () => {
  const own = await import("../src/lib/database/client");
  const copy = (await import(
    `../src/lib/database/client${COPY}`
  )) as typeof import("../src/lib/database/client");
  const previous = process.env.DATABASE_URL;
  // A pool connects on its first query; none is made here.
  process.env.DATABASE_URL = "postgres://nobody:nothing@127.0.0.1:1/none";

  try {
    await own.closeDatabaseClients();
    const client = copy.getDatabaseClient();
    const close = spyOn(client, "close");

    await own.closeDatabaseClients();

    expect(close).toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
