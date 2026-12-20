// A missing legacy field means automatic selection. A damaged selection must
// never widen that permission to the whole friend list.
function normalizeFriendBadTarget(value) {
    if (value === undefined || value === '') return '';
    if (typeof value !== 'string' && typeof value !== 'number') return 'invalid';
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 && String(id) === String(value) ? String(id) : 'invalid';
}

function validFriendBadControl(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
        && typeof value.friend === 'boolean' && typeof value.friend_bad === 'boolean'
        && typeof value.target === 'string' && normalizeFriendBadTarget(value.target) !== 'invalid';
}

module.exports = { normalizeFriendBadTarget, validFriendBadControl };
