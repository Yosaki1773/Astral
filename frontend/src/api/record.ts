import request from '@/utils/request';
import type { Record, RecordQuery, RecordListResponse, RecordActivityResponse, RequestStatus, RetryAction, RetryControl } from '@/types/record';

export function getRetryControl(id: number): Promise<{ status: RequestStatus; control: RetryControl | null }> {
    return request.get(`/record/${id}/retry.json`);
}

export function updateRetryControl(id: number, action: RetryAction): Promise<{ control: RetryControl | null }> {
    return request.post(`/record/${id}/retry.json`, { action });
}

export function listRecords(query?: RecordQuery): Promise<RecordListResponse> {
    return request.get('/record/list.json', { params: query });
}

export function latestRecords(limit?: number): Promise<Record[]> {
    return request.get('/record/latest.json', { params: { limit } });
}

export function getRecord(id: number): Promise<Record> {
    return request.get(`/record/${id}`);
}

export function getRecordActivity(id: number): Promise<RecordActivityResponse> {
    return request.get(`/record/${id}/activity.json`);
}

export function deleteRecord(id: number): Promise<void> {
    return request.delete(`/record/${id}`);
}

export function clearPayload(): Promise<{ cleared: number }> {
    return request.delete('/record/clear-payload');
}

export function clearAllRecords(): Promise<{ deleted: number }> {
    return request.delete('/record/clear-all');
}
