import assert from 'assert';

import { mintAsapToken } from './helpers/jwt.js';
import { getRoomState } from './helpers/test_observer.js';
import { createXmppClient, joinWithFocus } from './helpers/xmpp_client.js';

const CONFERENCE = 'conference.localhost';
const COMPONENT = 'endconference.localhost';
const BREAKOUT_MUC = 'breakout.conference.localhost';
const JITMEET_NS = 'http://jitsi.org/jitmeet';

let _roomCounter = 0;
const room = () => `end-conf-${++_roomCounter}@${CONFERENCE}`;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Creates a room (roomJid, a new one by default) with:
 *   - focus (joins first to satisfy the mod_muc_meeting_id jicofo lock)
 *   - moderator: a client whose token carries context.user.moderator=true,
 *     which mod_token_affiliation promotes to owner/moderator on join.
 *     The ?room= URL param sets jitsi_web_query_room so that
 *     mod_end_conference can locate the room.
 *
 * @param {object} [opts]
 * @param {string} [opts.roomJid]    Room JID, a new one by default.
 * @param {string} [opts.queryRoom]  ?room= value, the room JID node by default.
 * @returns {{ roomJid, roomName, focus, moderator }}
 */
async function createRoom({ roomJid = room(), queryRoom } = {}) {
    const roomName = roomJid.split('@')[0];

    const focus = await joinWithFocus(roomJid);

    const token = mintAsapToken({ room: roomName,
        context: { user: { moderator: true } } });
    const moderator = await createXmppClient({ params: { room: queryRoom ?? roomName,
        token } });

    await moderator.joinRoom(roomJid);

    return { roomJid,
        roomName,
        focus,
        moderator };
}

/**
 * Creates a breakout room of the room of the moderator, and moves the moderator into it: the focus joins the
 * breakout room first, as jicofo does, then the moderator joins it and leaves the main room.
 *
 * @param {object} focus - The focus client of the room.
 * @param {object} moderator - The moderator client, an occupant of roomJid.
 * @param {string} roomJid - The main room.
 * @returns {Promise<string>} The breakout room JID.
 */
async function moveModeratorToBreakoutRoom(focus, moderator, roomJid) {
    await moderator.sendBreakoutRoomsMessage(BREAKOUT_MUC, 'features/breakout-rooms/add', { subject: 'Group 1' });

    const parse = stanza => {
        try {
            return JSON.parse(stanza.getChild('json-message', JITMEET_NS)?.getText());
        } catch {
            return null;
        }
    };
    const hasBreakoutRoom = payload => payload?.event === 'features/breakout-rooms/update'
        && Object.values(payload.rooms ?? {}).some(r => !r.isMainRoom);
    const update = await moderator.waitForMessage(stanza => hasBreakoutRoom(parse(stanza)), 6000);
    const breakoutJid = Object.values(parse(update).rooms).find(r => !r.isMainRoom)?.jid;

    assert.ok(breakoutJid, 'the breakout room must be in the update');

    await focus.joinRoom(breakoutJid, 'focus');

    const presence = await moderator.joinRoom(breakoutJid);

    assert.notEqual(presence.attrs.type, 'error', 'the moderator must join the breakout room');
    await moderator.leaveRoom(roomJid);

    return breakoutJid;
}

/**
 * Disconnects all provided clients.
 *
 * @param {...object} clients - Clients to disconnect.
 * @returns {Promise<void>}
 */
async function disconnectAll(...clients) {
    await Promise.all(clients.map(c => c.disconnect()));
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('mod_end_conference', () => {

    // ── Successful destruction ───────────────────────────────────────────────

    it('moderator can end the conference — room is destroyed', async () => {
        const { roomJid, focus, moderator } = await createRoom();

        try {
            const before = await getRoomState(roomJid);

            assert.ok(before, 'room must exist before end_conference');

            await moderator.sendEndConference(COMPONENT);

            // Room destruction triggers an unavailable presence to all occupants.
            await moderator.waitForPresence(p => p.attrs.type === 'unavailable');

            const after = await getRoomState(roomJid);

            assert.strictEqual(after, null, 'room must be gone after end_conference');
        } finally {
            await disconnectAll(focus, moderator);
        }
    });

    it('moderator can end a conference whose name needs percent-encoding', async () => {
        // The web client puts the decoded name in ?room=, the room JID node is encoded.
        const { roomJid, focus, moderator } = await createRoom({
            roomJid: `end-conf-caf%c3%a9-${++_roomCounter}@${CONFERENCE}`,
            queryRoom: `end-conf-café-${_roomCounter}`
        });

        try {
            await moderator.sendEndConference(COMPONENT);
            await moderator.waitForPresence(p => p.attrs.type === 'unavailable');

            const after = await getRoomState(roomJid);

            assert.strictEqual(after, null, 'room must be gone after end_conference');
        } finally {
            await disconnectAll(focus, moderator);
        }
    });

    it('all occupants receive an unavailable presence with a destroy reason', async () => {
        const { roomJid, roomName, focus, moderator } = await createRoom();

        // A second participant so we can verify the unavailable broadcast.
        const participant = await createXmppClient({ params: { room: roomName } });

        await participant.joinRoom(roomJid);

        try {
            await moderator.sendEndConference(COMPONENT);

            // Both the moderator and the participant must receive the kick.
            const [ modPresence, partPresence ] = await Promise.all([
                moderator.waitForPresence(p => p.attrs.type === 'unavailable'),
                participant.waitForPresence(p => p.attrs.type === 'unavailable')
            ]);

            for (const [ label, presence ] of [ [ 'moderator', modPresence ], [ 'participant', partPresence ] ]) {
                const mucUser = presence.getChild('x', 'http://jabber.org/protocol/muc#user');

                assert.ok(mucUser, `${label} unavailable presence must contain muc#user <x>`);
                assert.ok(
                    mucUser.getChild('destroy'),
                    `${label} unavailable presence must contain a <destroy> element`
                );
            }
        } finally {
            await disconnectAll(focus, moderator, participant);
        }
    });


    it('moderator in a breakout room can end the conference', async () => {
        const { roomJid, focus, moderator } = await createRoom();

        try {
            await moveModeratorToBreakoutRoom(focus, moderator, roomJid);

            await moderator.sendEndConference(COMPONENT);

            // The main room is destroyed: the focus gets the destroy presence there, and the main room destroys
            // its breakout rooms with the same reason, so the moderator gets one in the breakout room.
            const isDestroyIn = host => p => p.attrs.type === 'unavailable'
                && p.attrs.from?.includes(`@${host}/`)
                && p.getChild('x', 'http://jabber.org/protocol/muc#user')?.getChild('destroy');
            const [ focusPresence, modPresence ] = await Promise.all([
                focus.waitForPresence(isDestroyIn(CONFERENCE)),
                moderator.waitForPresence(isDestroyIn(BREAKOUT_MUC))
            ]);

            for (const presence of [ focusPresence, modPresence ]) {
                const destroy = presence.getChild('x', 'http://jabber.org/protocol/muc#user').getChild('destroy');

                assert.strictEqual(destroy.getChildText('reason'), 'The meeting has been terminated');
            }
        } finally {
            await disconnectAll(focus, moderator);
        }
    });

    it('non-moderator in a breakout room cannot end the conference', async () => {
        const { roomJid, roomName, focus, moderator } = await createRoom();
        const participant = await createXmppClient({ params: { room: roomName } });

        try {
            await participant.joinRoom(roomJid);

            // The moderator creates the breakout room and moves to it, the participant follows.
            const breakoutJid = await moveModeratorToBreakoutRoom(focus, moderator, roomJid);

            await participant.joinRoom(breakoutJid);
            await participant.leaveRoom(roomJid);

            await participant.sendEndConference(COMPONENT);

            await new Promise(resolve => setTimeout(resolve, 300));

            const state = await getRoomState(roomJid);

            assert.ok(state, 'room must still exist after a non-moderator in a breakout room tries end_conference');
        } finally {
            await disconnectAll(focus, moderator, participant);
        }
    });

    // ── Non-moderator / non-occupant ─────────────────────────────────────────

    it('non-moderator participant cannot end the conference', async () => {
        const { roomJid, roomName, focus, moderator } = await createRoom();

        // Participant joins with ?room= but is NOT granted moderator.
        const participant = await createXmppClient({ params: { room: roomName } });

        await participant.joinRoom(roomJid);

        try {
            await participant.sendEndConference(COMPONENT);

            // No reply is sent; poll briefly to confirm the room is untouched.
            await new Promise(resolve => setTimeout(resolve, 300));

            const state = await getRoomState(roomJid);

            assert.ok(state, 'room must still exist after non-moderator end_conference attempt');
        } finally {
            await disconnectAll(focus, moderator, participant);
        }
    });

    it('non-occupant cannot end the conference', async () => {
        const { roomJid, roomName, focus, moderator } = await createRoom();

        // Client has the correct ?room= param but has never joined the MUC.
        const outsider = await createXmppClient({ params: { room: roomName } });

        try {
            await outsider.sendEndConference(COMPONENT);

            await new Promise(resolve => setTimeout(resolve, 300));

            const state = await getRoomState(roomJid);

            assert.ok(state, 'room must still exist after non-occupant end_conference attempt');
        } finally {
            await disconnectAll(focus, moderator, outsider);
        }
    });

    // ── Message filtering ────────────────────────────────────────────────────

    it('plain message without <end_conference/> element is ignored', async () => {
        const { roomJid, focus, moderator } = await createRoom();

        try {
            await moderator.sendPlainMessage(COMPONENT);

            await new Promise(resolve => setTimeout(resolve, 300));

            const state = await getRoomState(roomJid);

            assert.ok(state, 'room must still exist after message without end_conference element');
        } finally {
            await disconnectAll(focus, moderator);
        }
    });

});
