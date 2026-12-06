'use strict';

function isCurrentWorker(worker, account) {
    if (!worker || worker.stopping || typeof worker.process?.send !== 'function'
        || !account || account.autoLogin === false
        || (worker.credentialGeneration || '') !== (account.credentialGeneration || '')
        || (worker.sessionGeneration || '') !== (account.sessionGeneration || '')) return false;
    return worker.process.persistentSession
        ? worker.process.controlConnected === true && worker.process.businessInitialized === true
            && worker.sessionFacts?.game?.connected === true && worker.sessionFacts?.business?.ready === true
            && !!worker.sessionFacts.business.epoch
        : worker.status?.connection?.connected === true;
}

function getWorker(workers, accountId) {
    return Object.hasOwn(workers, accountId) ? workers[accountId] : null;
}

module.exports = { isCurrentWorker, getWorker };
