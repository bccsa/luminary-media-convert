// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, useRoute } from 'vue-router';
import App from './App.vue';

describe('App', () => {
    it('mounts the session view afresh for each session it is routed to', async () => {
        // The view loads its session when it mounts, so one reused for another
        // session would go on showing the one before.
        const mountedFor: string[] = [];
        const SessionView = defineComponent({
            setup() {
                mountedFor.push(useRoute().params.id as string);
                return () => h('div');
            },
        });
        const router = createRouter({
            history: createMemoryHistory(),
            routes: [
                { path: '/sessions', component: { render: () => h('div') } },
                {
                    path: '/sessions/:id',
                    name: 'session-detail',
                    component: SessionView,
                },
            ],
        });
        await router.push('/sessions/a');
        mount(App, { global: { plugins: [router] } });
        await flushPromises();

        // As the CMS does when it opens a session while another is on screen.
        await router.replace('/sessions/b');
        await flushPromises();

        expect(mountedFor).toEqual(['a', 'b']);
    });
});
