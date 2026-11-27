import request from '@/utils/request';
import type { StatusResponse, WelcomeResponse, UpdateStatusResponse, RecordStorageUsageResponse } from '@/types/system';

export function welcome(): Promise<WelcomeResponse> {
    return request.get('/welcome');
}

export function status(): Promise<StatusResponse> {
    return request.get('/status.json');
}

export function checkUpdate(force: boolean = false): Promise<UpdateStatusResponse> {
    return request.get(`/update.json${force ? '?force=1' : ''}`);
}

export function getRecordStorageUsage(): Promise<RecordStorageUsageResponse> {
    return request.get('/storage/usage.json');
}
