<template>
    <section v-if="control" class="retry-controls" aria-label="在途请求控制" :aria-busy="busy">
        <div class="retry-summary">
            <strong>{{ RETRY_PHASE_LABELS[control.phase] }}</strong>
            <span>尝试 {{ control.attempts }} 次</span>
            <span v-if="control.remaining_ms !== null">剩余 {{ remaining }}{{ frozen ? '（已冻结）' : '' }}</span>
            <span v-if="control.phase === 'interrupted'">已中止上游，原客户端仍在等待。</span>
            <span v-else-if="control.phase === 'paused' && control.in_flight">本次上游尝试仍在进行。</span>
        </div>
        <a-space wrap>
            <a-button v-if="allows('interrupt')" :disabled="busy" @click="apply('interrupt')">中止上游并挂起</a-button>
            <a-button v-if="allows('pause')" :disabled="busy" @click="apply('pause')">暂停后续重试</a-button>
            <a-button v-if="allows('resume')" type="primary" :disabled="busy" @click="apply('resume')">继续请求</a-button>
            <a-popconfirm v-if="allows('cancel')" title="彻底取消？原客户端将收到错误，且不能恢复。" ok-text="彻底取消" cancel-text="返回" @confirm="apply('cancel')">
                <a-button danger :disabled="busy">彻底取消请求</a-button>
            </a-popconfirm>
        </a-space>
    </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { getRetryControl, updateRetryControl } from '@/api/record';
import { RETRY_PHASE_LABELS } from '@/constants/record';
import { useAuthStore } from '@/stores/auth';
import { useTenantStore } from '@/stores/tenant';
import type { RetryAction, RetryControl } from '@/types/record';
import { notifyRequestError, notifySuccess } from '@/utils/requestFeedback';

const props = defineProps<{ recordId: number; active: boolean }>();
const emit = defineEmits<{ finished: [] }>();
const auth = useAuthStore();
const tenant = useTenantStore();
const control = ref<RetryControl | null>(null);
const busy = ref(false);
const frozen = computed(() => control.value?.phase === 'paused' || control.value?.phase === 'interrupted');
const remaining = computed(() => {
    const seconds = Math.ceil((control.value?.remaining_ms ?? 0) / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
});
let generation = 0;
let commandRevision = 0;

watch([() => props.recordId, () => props.active, () => auth.token, () => tenant.currentTenantId], ([id, active, token], _previous, cleanup) => {
    const view = ++generation;
    control.value = null;
    busy.value = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    cleanup(() => { ++generation; clearTimeout(timer); });
    if (!active || !id || !token) return;

    async function refresh() {
        const revision = commandRevision;
        try {
            if (!busy.value) {
                const result = await getRetryControl(id);
                if (view !== generation) return;
                if (revision === commandRevision && !busy.value) control.value = result.control;
                if (result.status === 'success' || result.status === 'failed') {
                    emit('finished');
                    return;
                }
            }
        } catch {
            if (view === generation && revision === commandRevision && !busy.value) control.value = null;
        }
        if (view === generation) timer = setTimeout(refresh, 1000);
    }
    void refresh();
}, { immediate: true });


function allows(action: RetryAction): boolean { return control.value?.actions.includes(action) ?? false; }


async function apply(action: RetryAction): Promise<void> {
    if (busy.value || !allows(action)) return;
    const view = generation;
    ++commandRevision;
    busy.value = true;
    try {
        const result = await updateRetryControl(props.recordId, action);
        if (view !== generation) return;
        control.value = result.control;
        notifySuccess('已收到操作');
    } catch (error) {
        if (view === generation) notifyRequestError(error, '请求控制操作失败');
    } finally {
        if (view === generation) busy.value = false;
    }
}
</script>

<style scoped>
.retry-controls { display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; align-items: center; padding: 12px 16px; }
.retry-summary { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; }
</style>
