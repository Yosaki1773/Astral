import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sutando } from "sutando";
import ormService from "../../../src/service/ormService";
import { RunMode } from "../../../src/constants";


async function connectWithResult(changes: number, results: Record<string, unknown>[] = [], lastRowId = 0) {
    const result = { results, success: true, meta: { changes, last_row_id: lastRowId } };
    const statement = {
        bind: (..._bindings: unknown[]) => statement,
        run: async () => result,
        all: async () => result,
    };
    await ormService.connectWorker({ prepare: (_sql: string) => statement });
    return ormService.getKnex();
}


describe("Worker ORM write results", () => {
    beforeAll(async () => {
        await ormService.init({ mode: RunMode.WORKER });
    });

    afterAll(async () => {
        await sutando.destroyAll();
    });

    it.each([0, 1, 3])("returns %s affected rows for conditional updates", async changes => {
        const knex = await connectWithResult(changes);
        expect(await knex("record").where("status", "processing").update({ status: "failed" })).toBe(changes);
    });

    it("returns the deleted row count", async () => {
        const knex = await connectWithResult(3);
        expect(await knex("record").where("tenant_id", 1).delete()).toBe(3);
    });

    it("returns the affected row count for counters", async () => {
        const knex = await connectWithResult(1);
        expect(await knex("user").where("id", 1).increment("balance", 10)).toBe(1);
    });

    it("preserves inserted IDs and explicit returning rows", async () => {
        const knex = await connectWithResult(1, [{ id: 42 }], 42);
        expect(await knex("record").insert({ status: "init" })).toEqual([42]);
        expect(await knex("record").insert({ status: "init" }).returning("id")).toEqual([{ id: 42 }]);
        expect(await knex("record").where("id", 42).update({ status: "failed" }).returning("id")).toEqual([{ id: 42 }]);
        expect(await knex("record").select("id")).toEqual([{ id: 42 }]);
    });
});
