const { resolveAccountId: resolveAccountIdByList, normalizeAccountRef } = require('../../../src/services/account-resolver');
const { createDataProvider } = require('../../../src/runtime/data-provider');

function createHistoricalDataProvider(deps) {
    const { callWorkerApi, getAccounts } = deps;
    function resolveAccountId(ref) {
        const normalized = normalizeAccountRef(ref);
        return normalized && (resolveAccountIdByList(getAccounts().accounts || [], normalized) || normalized);
    }
    return {
        ...createDataProvider(deps),
        getSweetPotatoReadScope: ref => callWorkerApi(resolveAccountId(ref), 'getSweetPotatoReadScope', { _timeoutMs: 2500 }),
        getSweetPotatoActivity: (ref, scope) => callWorkerApi(resolveAccountId(ref), 'getSweetPotatoActivity', scope, { _timeoutMs: 45000 }),
        runSweetPotatoTrade: (ref, action, params, scope) => callWorkerApi(resolveAccountId(ref), 'runSweetPotatoTrade', action, params, scope, { _timeoutMs: 90000 }),
    };
}

module.exports = { createHistoricalDataProvider };
