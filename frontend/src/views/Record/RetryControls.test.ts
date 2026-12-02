import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { getRetryControl, updateRetryControl } from '@/api/record';
import type { RetryControl } from '@/types/record';
import RetryControls from './RetryControls.vue';

vi.mock('@/api/record', () => ({ getRetryControl: vi.fn(), updateRetryControl: vi.fn() }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ token: 'admin' }) }));
vi.mock('@/stores/tenant', () => ({ useTenantStore: () => ({ currentTenantId: '1' }) }));
vi.mock('@/utils/requestFeedback', () => ({ notifySuccess: vi.fn(), notifyRequestError: vi.fn() }));

const requesting: RetryControl = { phase: 'requesting', in_flight: true, attempts: 1, remaining_ms: null, actions: ['interrupt', 'cancel'] };
const held: RetryControl = { ...requesting, phase: 'interrupted', in_flight: false, actions: ['resume', 'cancel'] };
let wrapper: VueWrapper | undefined;

afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.resetAllMocks();
    vi.useRealTimers();
});

function button(label: string) {
    return wrapper!.findAll('button').find(node => node.text() === label)!;
}

describe('in-flight request controls', () => {
    it('reflects a hold and lets the administrator resume the same record', async () => {
        vi.mocked(getRetryControl).mockResolvedValue({ status: 'processing', control: requesting });
        vi.mocked(updateRetryControl).mockResolvedValueOnce({ control: held }).mockResolvedValueOnce({ control: requesting });
        wrapper = mount(RetryControls, { props: { recordId: 8, active: true } });
        await flushPromises();
        await button('中止上游并挂起').trigger('click');
        await flushPromises();
        expect(wrapper.text()).toContain('原客户端仍在等待');
        await button('继续请求').trigger('click');
        await flushPromises();
        expect(updateRetryControl).toHaveBeenNthCalledWith(1, 8, 'interrupt');
        expect(updateRetryControl).toHaveBeenNthCalledWith(2, 8, 'resume');
        expect(wrapper.text()).toContain('正在请求上游');
    });

    it('ignores an earlier record response and stops updating when the new request finishes', async () => {
        let resolveOld!: (value: Awaited<ReturnType<typeof getRetryControl>>) => void;
        vi.mocked(getRetryControl)
            .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
            .mockResolvedValueOnce({ status: 'success', control: null });
        wrapper = mount(RetryControls, { props: { recordId: 8, active: true } });
        await wrapper.setProps({ recordId: 9 });
        await flushPromises();
        resolveOld({ status: 'processing', control: held });
        await flushPromises();
        expect(wrapper.text()).not.toContain('已挂起');
        expect(wrapper.emitted('finished')).toHaveLength(1);
        expect(getRetryControl).toHaveBeenCalledTimes(2);
    });
});
