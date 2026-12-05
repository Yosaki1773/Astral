import ormService from "./ormService";
import configService from "./configService";
import storageManager from "../manager/storageManager";
import { ConfigKey, RecordPayloadStorage } from "../constants";
import customError from "../customError";

let r2Bucket: R2Bucket | null = null;

function setR2Bucket(bucket: R2Bucket | null | undefined) {
    r2Bucket = bucket ?? null;
}

function assertValidKey(key: string) {
    if (!key || !key.trim()) {
        throw new customError.AppError("object key is required", 400);
    }
}

function assertValidPrefix(prefix: string) {
    if (!prefix || !prefix.trim()) {
        throw new customError.AppError("object key prefix is required", 400);
    }
}

function getWorkerBucket(): R2Bucket {
    if (!r2Bucket) {
        throw new customError.AppError("R2 object bucket is not configured", 500);
    }
    return r2Bucket;
}

function isValidStorageLocation(value: string): value is RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2 {
    return value === RecordPayloadStorage.DATABASE || value === RecordPayloadStorage.R2;
}

async function resolveStorageLocation(): Promise<RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2> {
    const configured = (await configService.getConfig(ConfigKey.RECORD_PAYLOAD_STORAGE)).getString().trim();
    if (isValidStorageLocation(configured)) {
        return configured;
    }

    if (ormService.isWorker && r2Bucket) {
        return RecordPayloadStorage.R2;
    }

    return RecordPayloadStorage.DATABASE;
}

function alternateStorageLocation(
    location: RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2,
): RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2 {
    return location === RecordPayloadStorage.R2
        ? RecordPayloadStorage.DATABASE
        : RecordPayloadStorage.R2;
}

function isLocationAvailable(location: RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2): boolean {
    if (location === RecordPayloadStorage.R2) {
        return r2Bucket !== null;
    }
    return true;
}

function assertLocationAvailable(location: RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2) {
    if (location === RecordPayloadStorage.R2) {
        getWorkerBucket();
    }
}

async function putToLocation(
    location: RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2,
    key: string,
    data: Uint8Array,
) {
    if (location === RecordPayloadStorage.R2) {
        await getWorkerBucket().put(key, data);
        return;
    }

    await storageManager.putToTable(key, data);
}

async function getFromLocation(
    location: RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2,
    key: string,
): Promise<Uint8Array | null> {
    if (location === RecordPayloadStorage.R2) {
        const object = await getWorkerBucket().get(key);
        if (!object) {
            return null;
        }
        return new Uint8Array(await object.arrayBuffer());
    }

    const object = await storageManager.getFromTable(key);
    return object?.data ?? null;
}

async function deleteFromLocation(
    location: RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2,
    key: string,
) {
    if (location === RecordPayloadStorage.R2) {
        await getWorkerBucket().delete(key);
        return;
    }

    await storageManager.deleteFromTable(key);
}

async function deleteByPrefixFromLocation(
    location: RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2,
    prefix: string,
): Promise<number> {
    if (location === RecordPayloadStorage.R2) {
        const bucket = getWorkerBucket();
        let cursor: string | undefined;
        const deleteBatches: string[][] = [];
        let deleted = 0;

        do {
            const page = await bucket.list({ cursor, limit: 1000, prefix });
            const keys = page.objects.map(object => object.key);
            if (keys.length > 0) {
                deleteBatches.push(keys);
                deleted += keys.length;
            }
            cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);

        for (const keys of deleteBatches) {
            await bucket.delete(keys);
        }

        return deleted;
    }

    return storageManager.deleteFromTableByPrefix(prefix);
}

async function put(key: string, data: Uint8Array) {
    assertValidKey(key);

    const location = await resolveStorageLocation();
    assertLocationAvailable(location);
    await putToLocation(location, key, data);

    const fallback = alternateStorageLocation(location);
    if (isLocationAvailable(fallback)) {
        await deleteFromLocation(fallback, key);
    }
}

async function get(key: string): Promise<Uint8Array | null> {
    assertValidKey(key);

    const location = await resolveStorageLocation();
    assertLocationAvailable(location);

    const primary = await getFromLocation(location, key);
    if (primary) {
        return primary;
    }

    const fallback = alternateStorageLocation(location);
    if (!isLocationAvailable(fallback)) {
        return null;
    }

    return getFromLocation(fallback, key);
}

async function deleteObject(key: string) {
    assertValidKey(key);

    const location = await resolveStorageLocation();
    assertLocationAvailable(location);

    await deleteFromLocation(location, key);

    const fallback = alternateStorageLocation(location);
    if (isLocationAvailable(fallback)) {
        await deleteFromLocation(fallback, key);
    }
}


async function deleteByPrefix(prefix: string): Promise<number> {
    assertValidPrefix(prefix);

    const location = await resolveStorageLocation();
    assertLocationAvailable(location);

    let deleted = await deleteByPrefixFromLocation(location, prefix);

    const fallback = alternateStorageLocation(location);
    if (isLocationAvailable(fallback)) {
        deleted += await deleteByPrefixFromLocation(fallback, prefix);
    }

    return deleted;
}


async function listKeysByPrefixFromLocation(
    location: RecordPayloadStorage.DATABASE | RecordPayloadStorage.R2,
    prefix: string,
): Promise<string[]> {
    if (location === RecordPayloadStorage.R2) {
        const bucket = getWorkerBucket();
        const keys: string[] = [];
        let cursor: string | undefined;
        do {
            const page = await bucket.list({ cursor, limit: 1000, prefix });
            for (const obj of page.objects) {
                keys.push(obj.key);
            }
            cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
        return keys;
    }

    return storageManager.listKeysByPrefix(prefix);
}


/**
 * 列出指定前缀下所有可读取对象的 key（不读取数据），合并主存储与回退存储并去重。
 * R2 用 bucket.list 走元数据分页；DB 只 select 主键列，与 get 的双后端读取范围一致。
 */
async function listKeysByPrefix(prefix: string): Promise<string[]> {
    assertValidPrefix(prefix);

    const location = await resolveStorageLocation();
    assertLocationAvailable(location);
    const keys = new Set(await listKeysByPrefixFromLocation(location, prefix));

    const fallback = alternateStorageLocation(location);
    if (isLocationAvailable(fallback)) {
        for (const key of await listKeysByPrefixFromLocation(fallback, prefix)) {
            keys.add(key);
        }
    }

    return [...keys];
}


async function putText(key: string, text: string) {
    await put(key, new TextEncoder().encode(text));
}

async function getText(key: string): Promise<string | null> {
    const data = await get(key);
    if (!data) {
        return null;
    }
    return new TextDecoder().decode(data);
}


/**
 * 批量文本读取器：只解析一次存储位置并复用 TextDecoder，避免高频扫描时反复查 config 表。
 */
async function createTextReader(): Promise<(key: string) => Promise<string | null>> {
    const location = await resolveStorageLocation();
    assertLocationAvailable(location);
    const fallback = alternateStorageLocation(location);
    const hasFallback = isLocationAvailable(fallback);
    const decoder = new TextDecoder();

    return async (key: string): Promise<string | null> => {
        assertValidKey(key);
        const primary = await getFromLocation(location, key);
        if (primary) {
            return decoder.decode(primary);
        }
        if (!hasFallback) {
            return null;
        }
        const secondary = await getFromLocation(fallback, key);
        return secondary ? decoder.decode(secondary) : null;
    };
}


export default {
    setR2Bucket,
    put,
    get,
    delete: deleteObject,
    deleteByPrefix,
    listKeysByPrefix,
    putText,
    getText,
    createTextReader,
};
