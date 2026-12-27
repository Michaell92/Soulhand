import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

import { players } from "../src/config/index.js";
import {
  applyOnlineMove,
  createOnlineGame,
  onlineEventsFor,
  onlineViewFor,
} from "../src/services/gameEngine/onlineGame.js";

const PORT = 8080;
const PING_EVERY_MS = 10_000;
const TURN_MS = 60_000;
const FORFEIT_AFTER_MS = 60_000;

let waitingPlayer = null; // { socket, heroKey } or null
const seats = new Map(); // socket → { match, seat }

/* === Sending messages === */

function send(socket, message) {
  socket.send(JSON.stringify(message));
}

function otherSeat(seat) {
  return seat === "user" ? "ai" : "user";
}

// Everything a player needs to draw the whole board.
// The type is "start" for a new match and "resume" to replace the board.
function sendWholeBoard(match, seat, type) {
  send(match.sockets[seat], {
    type,
    token: match.tokens[seat],
    view: onlineViewFor(match.game, seat),
    history: match.histories[seat],
    turnMsLeft: match.turnEndsAt - Date.now(),
    rivalAway: Boolean(match.forfeitTimers[otherSeat(seat)]),
  });
}

/* === Starting and finishing a match === */

function startMatch(first, second) {
  const match = {
    id: randomUUID(),
    game: createOnlineGame(first.heroKey, second.heroKey),
    sockets: { user: first.socket, ai: second.socket },
    tokens: { user: randomUUID(), ai: randomUUID() },
    histories: { user: [], ai: [] },
    forfeitTimers: { user: null, ai: null },
    turnTimer: null,
    turnEndsAt: null,
  };

  seats.set(first.socket, { match, seat: "user" });
  seats.set(second.socket, { match, seat: "ai" });

  startTurnTimer(match);

  sendWholeBoard(match, "user", "start");
  sendWholeBoard(match, "ai", "start");
}

function finishMatch(match) {
  clearTimeout(match.turnTimer);
  clearTimeout(match.forfeitTimers.user);
  clearTimeout(match.forfeitTimers.ai);

  seats.delete(match.sockets.user);
  seats.delete(match.sockets.ai);
}

function forfeitMatch(match, loserSeat) {
  match.game = { ...match.game, winner: otherSeat(loserSeat) };

  for (const viewer of ["user", "ai"]) {
    send(match.sockets[viewer], {
      type: "update",
      actor: viewer === loserSeat ? "user" : "ai",
      events: [],
      view: onlineViewFor(match.game, viewer),
      forfeit: true,
    });
  }

  finishMatch(match);
}

/* === Playing === */

// Throws an error if the move is illegal. The match is then left unchanged.
function playMove(match, seat, move) {
  const turnBefore = match.game.turn;
  const next = applyOnlineMove(match.game, { ...move, side: seat });

  match.game = next;

  if (next.turn !== turnBefore) {
    startTurnTimer(match);
  }

  for (const viewer of ["user", "ai"]) {
    const actor = viewer === seat ? "user" : "ai";
    const events = onlineEventsFor(next.events, seat, viewer);

    for (const event of events) {
      match.histories[viewer].push({ ...event, turn: turnBefore, side: actor });
    }

    send(match.sockets[viewer], {
      type: "update",
      actor,
      events,
      view: onlineViewFor(next, viewer),
      turnMsLeft: match.turnEndsAt - Date.now(),
    });
  }

  if (next.winner) {
    finishMatch(match);
  }
}

function startTurnTimer(match) {
  clearTimeout(match.turnTimer);

  match.turnEndsAt = Date.now() + TURN_MS;
  match.turnTimer = setTimeout(() => endTurnForPlayer(match), TURN_MS);
}

// Time is up. The rules require a draw before a turn can end.
function endTurnForPlayer(match) {
  const seat = match.game.active;

  if (match.game.needsDraw) {
    playMove(match, seat, { type: "draw" });
  }

  playMove(match, seat, { type: "endTurn" });
}

/* === Handling messages from the browser === */

function handleJoin(socket, heroKey) {
  const heroExists = players.some((player) => player.key === heroKey);
  const alreadyJoined = seats.has(socket) || waitingPlayer?.socket === socket;

  if (!heroExists || alreadyJoined) return;

  if (!waitingPlayer) {
    waitingPlayer = { socket, heroKey };
    send(socket, { type: "waiting" });
    return;
  }

  const first = waitingPlayer;
  waitingPlayer = null;

  startMatch(first, { socket, heroKey });
}

function handleMove(socket, move) {
  const entry = seats.get(socket);

  if (!entry) return;

  try {
    playMove(entry.match, entry.seat, move);
  } catch (error) {
    console.log("Rejected move:", error.message);

    // Send the real board again, so the player's screen doesn't stay stuck.
    sendWholeBoard(entry.match, entry.seat, "resume");
  }
}

function handleLeave(socket) {
  const entry = seats.get(socket);

  if (!entry) return;

  forfeitMatch(entry.match, entry.seat);
}

function handleDisconnect(socket) {
  if (waitingPlayer?.socket === socket) {
    waitingPlayer = null;
  }

  const entry = seats.get(socket);

  if (!entry) return;

  const { match, seat } = entry;
  seats.delete(socket);

  match.forfeitTimers[seat] = setTimeout(
    () => forfeitMatch(match, seat),
    FORFEIT_AFTER_MS
  );

  send(match.sockets[otherSeat(seat)], { type: "rival", away: true });
}

function parseMessage(data) {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

/* === The server === */

const server = new WebSocketServer({ port: PORT, maxPayload: 4096 });

console.log(`Server running on port ${PORT}`);

server.on("connection", (socket) => {
  console.log("A player connected. Open connections:", server.clients.size);

  socket.isAlive = true;

  socket.on("pong", () => {
    socket.isAlive = true;
  });

  socket.on("message", (data) => {
    const message = parseMessage(data);

    switch (message?.type) {
      case "join":
        handleJoin(socket, message.heroKey);
        break;

      case "move":
        handleMove(socket, message.move);
        break;

      case "leave":
        handleLeave(socket);
        break;

      case "rejoin":
        // Step 4 will look up message.token here.
        send(socket, { type: "expired" });
        break;

      default:
        console.log("Ignored an unknown message");
    }
  });

  socket.on("close", () => {
    console.log("A player left");
    handleDisconnect(socket);
  });

  // Without this listener, a broken connection would crash the server.
  socket.on("error", (error) => {
    console.log("Connection error:", error.message);
  });
});

// There are two kinds of ping. The JSON message tells our client that the
// server is alive. socket.ping() is built into WebSockets: the browser answers
// it by itself with a "pong", which tells the server that the player is alive.
setInterval(() => {
  for (const socket of server.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }

    socket.isAlive = false;
    socket.ping();
    send(socket, { type: "ping" });
  }
}, PING_EVERY_MS);
