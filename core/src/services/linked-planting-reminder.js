const { isCurrentWorker, getWorker } = require('../runtime/linked-account-worker');
const { randomUUID } = require('node:crypto');
const { getAccounts, getHarvestLink, isAutomationOn } = require('../models/store');

const STARTUP_DELAY_MS = 5_000;
const RECHECK_INTERVAL_MS = 15_000;
const SNAPSHOT_MAX_AGE_MS = 30_000;
const REMINDER_TYPE = 'linked_planting_reminder';
const PROMPT_TYPE = 'linked_planting_prompt';
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const reminderText = '关联主号有空地。请在 QQ 农场打开主号的好友个人信息页，确认密友达到 4 级且已开启帮收帮种，再在游戏内查看可补种的地块和自己仓库里的可选种子。';

const moduleStartedAt = Date.now();
const lastObserved = new Map();
const lastReceived = new Map();
const relayState = new WeakMap();

function observeLinkedEmptyPlots(accountId, emptyLandIds, autoPlantEnabled, sendToMaster) {
    const id = String(accountId || '');
    if (!id) return false;
    if (autoPlantEnabled === true) {
        lastObserved.delete(id);
        return false;
    }
    // Only a successful own-farm snapshot can confirm that there are zero empty plots.
    if (autoPlantEnabled !== false || !Array.isArray(emptyLandIds)
        || emptyLandIds.some(value => !Number.isSafeInteger(value) || value <= 0)) return false;
    if (emptyLandIds.length === 0) {
        lastObserved.delete(id);
        return false;
    }

    const now = Date.now();
    if (now - moduleStartedAt < STARTUP_DELAY_MS) return false;
    const lands = [...new Set(emptyLandIds)].sort((left, right) => left - right);
    const signature = lands.join(',');
    let state = lastObserved.get(id);
    if (!state || state.signature !== signature) {
        state = { signature, revision: randomUUID(), checkedAt: -Infinity };
        lastObserved.set(id, state);
    }
    if (now - state.checkedAt < RECHECK_INTERVAL_MS) return false;
    state.checkedAt = now;

    try {
        if (!getHarvestLink(id).altAccountIds.length) return false;
        sendToMaster({
            type: REMINDER_TYPE,
            revision: state.revision,
            emptyLandCount: lands.length,
            observedAt: now,
            sourceEpoch: process.env.FARM_SESSION_EPOCH || '',
        });
        return true;
    } catch {
        // Reminders are optional. Failure must not interrupt own harvest or farm work.
        return false;
    }
}

function freshSnapshot(msg, now) {
    return typeof msg.revision === 'string' && UUID.test(msg.revision)
        && Number.isSafeInteger(msg.emptyLandCount) && msg.emptyLandCount > 0
        && Number.isSafeInteger(msg.observedAt) && msg.observedAt <= now
        && now - msg.observedAt <= SNAPSHOT_MAX_AGE_MS;
}

function relayPlantingReminder(sourceId, msg, workers) {
    const id = String(sourceId || '');
    const now = Date.now();
    const source = getWorker(workers, id);
    if (msg?.type !== REMINDER_TYPE || !source || !freshSnapshot(msg, now)
        || msg.observedAt < source.startedAt
        || msg.sourceEpoch !== (source.sessionFacts?.business?.epoch || '')) return 0;

    const previous = relayState.get(source);
    if (previous && msg.observedAt <= previous.observedAt) return 0;

    try {
        const { altAccountIds } = getHarvestLink(id);
        if (!altAccountIds.length || isAutomationOn('plant', id)) return 0;
        const accounts = getAccounts().accounts;
        const sourceAccount = accounts.find(account => String(account.id) === id);
        if (!isCurrentWorker(source, sourceAccount)) return 0;

        const sameRound = previous?.revision === msg.revision;
        const delivered = sameRound ? previous.delivered : new Set();
        relayState.set(source, { revision: msg.revision, observedAt: msg.observedAt, delivered });

        let relayed = 0;
        for (const altId of altAccountIds) {
            if (altId === id) continue;
            const target = getWorker(workers, altId);
            const account = accounts.find(candidate => String(candidate.id) === altId);
            if (!isCurrentWorker(target, account)) continue;

            const { linkId, mainAccountId } = getHarvestLink(altId);
            if (mainAccountId !== id || typeof linkId !== 'string' || !UUID.test(linkId) || delivered.has(linkId)) continue;

            try {
                // The control payload carries only routing and freshness data for the linked accounts.
                const accepted = target.process.send({
                    type: PROMPT_TYPE,
                    altAccountId: altId,
                    mainAccountId: id,
                    linkId,
                    revision: msg.revision,
                    emptyLandCount: msg.emptyLandCount,
                    observedAt: msg.observedAt,
                    targetEpoch: target.sessionFacts?.business?.epoch || '',
                    mainCredentialGeneration: sourceAccount.credentialGeneration || '',
                    mainSessionGeneration: sourceAccount.sessionGeneration || '',
                    credentialGeneration: account.credentialGeneration || '',
                    sessionGeneration: account.sessionGeneration || '',
                });
                // ChildProcess.send may return false for backpressure after accepting a message.
                if (target.process.persistentSession && accepted === false) continue;
                delivered.add(linkId);
                relayed++;
            } catch { /* A closed worker may receive a new snapshot after reconnecting. */ }
        }
        return relayed;
    } catch {
        return 0;
    }
}

function receivePlantingReminder(accountId, msg) {
    const id = String(accountId || '');
    if (!id || msg?.type !== PROMPT_TYPE || msg.altAccountId !== id || msg.mainAccountId === id
        || msg.targetEpoch !== (process.env.FARM_SESSION_EPOCH || '') || !freshSnapshot(msg, Date.now())
        || typeof msg.linkId !== 'string' || !UUID.test(msg.linkId)) return false;

    const previous = lastReceived.get(id);
    if (previous && (msg.observedAt <= previous.observedAt
        || (previous.linkId === msg.linkId && previous.revision === msg.revision))) return false;

    try {
        const { mainAccountId, linkId } = getHarvestLink(id);
        if (mainAccountId !== msg.mainAccountId || linkId !== msg.linkId) return false;
        const accounts = getAccounts().accounts;
        const account = accounts.find(candidate => String(candidate.id) === id);
        const main = accounts.find(candidate => String(candidate.id) === mainAccountId);
        if (!account || account.autoLogin === false || (account.credentialGeneration || '') !== msg.credentialGeneration
            || (account.sessionGeneration || '') !== msg.sessionGeneration
            || !main || main.autoLogin === false || (main.credentialGeneration || '') !== msg.mainCredentialGeneration
            || (main.sessionGeneration || '') !== msg.mainSessionGeneration) return false;

        require('./daily-events').recordEvent(id, 'info', 'linked_planting_reminder', reminderText);
        require('../utils/utils').log('农场', reminderText, { accountId: id, module: 'farm', event: '密友帮种提醒' });
        lastReceived.set(id, { revision: msg.revision, linkId: msg.linkId, observedAt: msg.observedAt });
        return true;
    } catch {
        return false;
    }
}

module.exports = { observeLinkedEmptyPlots, relayPlantingReminder, receivePlantingReminder };
