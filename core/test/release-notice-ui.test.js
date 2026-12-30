'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const h = require('./activity-availability.test');
const { WEB, vue, render, makeNode, compileSfcModule, findAll, textOf, click, flush, deferred } = h;
const { createRouter, createMemoryHistory, routerKey, routeLocationKey, START_LOCATION } =
    require(path.join(WEB, 'node_modules', 'vue-router'));

test('dashboard ignores obsolete release lookups and dismisses the current version only', async t => {
    const user = vue.reactive({ token: '', userInfo: { role: 'user' }, username: 'fixture' });
    const session = generation => `fixture-${generation}`;
    const requests = [];
    const Component = compileSfcModule(path.join(WEB, 'src/components/overview/ProgramUpdateNotice.vue'), spec => {
        if (spec === 'vue') return vue;
        if (spec === '@/stores/user') return { useUserStore: () => user };
        if (spec === '@/api') return { default: { get(url, options) {
            assert.equal(url, '/api/admin/release-notice');
            assert.equal(options.errorFeedback, 'consumer');
            const pending = deferred();
            requests.push(pending);
            return pending.promise;
        } } };
    });
    const placeholder = { render: () => null };
    const router = createRouter({ history: createMemoryHistory(), routes: [
        { path: '/', name: 'dashboard', component: placeholder },
        { path: '/admin', name: 'admin', component: placeholder },
    ] });
    await router.push({ name: 'dashboard' });
    const route = Object.fromEntries(Object.keys(START_LOCATION).map(key => [key, null]));
    for (const key of Object.keys(route)) Object.defineProperty(route, key, { get: () => router.currentRoute.value[key] });
    const Wrapper = { setup() {
        vue.provide(routerKey, router);
        vue.provide(routeLocationKey, route);
        return () => vue.h(Component);
    } };
    const root = makeNode('root');
    const mount = () => render(vue.h(Wrapper), root);
    const unmount = () => render(null, root);
    const response = version => ({ data: { ok: true, notice: { latestVersion: version } } });
    t.after(unmount);
    mount();
    user.token = session(1);
    await flush();
    assert.equal(requests.length, 0);
    user.userInfo.role = 'admin';
    await flush();
    assert.equal(requests.length, 1);
    user.userInfo.role = 'user';
    await flush();
    requests[0].resolve(response('2.17.0'));
    await flush();
    assert.equal(textOf(root), '');

    user.userInfo.role = 'super_admin';
    await flush();
    unmount();
    requests[1].resolve(response('2.17.0'));
    await flush();
    mount();
    requests[2].resolve(response('2.17.0'));
    await flush();
    assert.match(textOf(root), /v2\.17\.0/);
    const [button] = findAll(root, node => node.tag === 'button');
    click(button);
    await flush();
    assert.equal(textOf(root), '');
    unmount();
    mount();
    requests[3].resolve(response('2.17.0'));
    await flush();
    assert.equal(textOf(root), '');
    user.token = session(2);
    await flush();
    requests[4].resolve(response('2.18.0'));
    await flush();
    const [link] = findAll(root, node => node.tag === 'a');
    assert.equal(link.props.href, '/admin?section=program-update');
    await link.props.onClick({ preventDefault() {} });
    assert.equal(router.currentRoute.value.query.section, 'program-update');
});
