import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import storageManager from "../../src/manager/storageManager";
import recordService from "../../src/service/recordService";
import ormService from "../../src/service/ormService";
import { RunMode } from "../../src/constants";
import dbHelper from "../helpers/dbHelper";
import ormTestHelper from "../helpers/ormTestHelper";
import requestHelper from "../helpers/requestHelper";
import { setupAdminUser } from "../globalSetup";


describe("record storage usage (node, real db)", () => {
    beforeAll(async () => {
        await ormTestHelper.connectNodeOrm();
    });

    beforeEach(async () => {
        ormService.mode = RunMode.NODE;
        await dbHelper.truncate();
    });

    afterEach(() => {
        ormService.mode = RunMode.NODE;
    });

    it("returns zero when no record payloads exist, excluding other stored objects", async () => {
        await storageManager.putToTable("recording/1", new Uint8Array(100));
        await storageManager.putToTable("other/record/1", new Uint8Array(200));

        expect(await recordService.getPayloadStorageSize()).toBe(0);
    });

    it("reports stored UTF-8 bytes through the authenticated settings endpoint", async () => {
        const adminToken = await setupAdminUser();
        const first = new TextEncoder().encode(JSON.stringify({ request: "中文😀", response: "reply" }));
        const second = new TextEncoder().encode(JSON.stringify({ request: "another", response: null }));
        await storageManager.putToTable("record/1", first);
        await storageManager.putToTable("record/2", second);
        await storageManager.putToTable("recording/3", new Uint8Array(500));

        const unauthorized = await requestHelper.get("/storage/usage.json");
        expect(unauthorized.status).toBe(401);
        const response = await requestHelper.get("/storage/usage.json", adminToken);
        expect(response.status).toBe(200);
        expect(response.body.record_payload_size_bytes).toBe(first.byteLength + second.byteLength);
    });

    it("reflects overwrite, deletion and payload cleanup rather than cumulative written bytes", async () => {
        await storageManager.putToTable("record/1", new Uint8Array(100));
        await storageManager.putToTable("record/2", new Uint8Array(200));
        expect(await recordService.getPayloadStorageSize()).toBe(300);

        await storageManager.putToTable("record/1", new Uint8Array(10));
        expect(await recordService.getPayloadStorageSize()).toBe(210);
        await storageManager.deleteFromTable("record/2");
        expect(await recordService.getPayloadStorageSize()).toBe(10);
        await recordService.clearPayloads();
        expect(await recordService.getPayloadStorageSize()).toBe(0);
    });

    it("does not report database-only bytes as total usage in Worker mode", async () => {
        await storageManager.putToTable("record/1", new Uint8Array(100));
        ormService.mode = RunMode.WORKER;

        expect(await recordService.getPayloadStorageSize()).toBeNull();
    });
});
