// server.js
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  path: "/socket.io",
});

app.use(express.static("public"));

/**
 * rooms[roomId] = {
 *   board: Array(64)  // 'E','B','W'
 *   current: 'B' | 'W',
 *   players: { socketId: 'B' | 'W' },
 * }
 */
const rooms = {};

const SIZE = 8;

// 盤の初期配置を作る
function createInitialBoard() {
  const b = Array(SIZE * SIZE).fill('E');
  const mid = SIZE / 2;
  // 中央4マス
  b[(mid - 1) * SIZE + (mid - 1)] = 'W';
  b[(mid) * SIZE + (mid)]         = 'W';
  b[(mid - 1) * SIZE + (mid)]     = 'B';
  b[(mid) * SIZE + (mid - 1)]     = 'B';
  return b;
}

function inBounds(x, y) {
  return x >= 0 && x < SIZE && y >= 0 && y < SIZE;
}

function idx(x, y) {
  return y * SIZE + x;
}

// 置いた時にひっくり返せる石の index を全部返す
function getFlips(board, x, y, color) {
  const index = idx(x, y);
  if (!inBounds(x, y) || board[index] !== 'E') return [];

  const opp = color === 'B' ? 'W' : 'B';
  const dirs = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1],
  ];

  let flips = [];

  for (const [dx, dy] of dirs) {
    let nx = x + dx;
    let ny = y + dy;
    let temp = [];

    while (inBounds(nx, ny) && board[idx(nx, ny)] === opp) {
      temp.push(idx(nx, ny));
      nx += dx;
      ny += dy;
    }

    if (temp.length > 0 && inBounds(nx, ny) && board[idx(nx, ny)] === color) {
      // 自分の石で挟めた
      flips = flips.concat(temp);
    }
  }

  return flips;
}

function hasAnyValidMove(board, color) {
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (getFlips(board, x, y, color).length > 0) {
        return true;
      }
    }
  }
  return false;
}

// 実際に石を置いてゲーム状態を更新
function applyMove(room, color, x, y) {
  const board = room.board;
  const flips = getFlips(board, x, y, color);
  if (flips.length === 0) {
    return { ok: false, reason: "そのマスには置けません" };
  }

  // 置く
  board[idx(x, y)] = color;
  // ひっくり返す
  flips.forEach(i => board[i] = color);

  const opp = color === 'B' ? 'W' : 'B';
  let next = opp;
  let passed = false;
  let gameOver = false;
  let winner = null;

  if (!hasAnyValidMove(board, opp)) {
    // 相手がどこにも置けない
    if (hasAnyValidMove(board, color)) {
      // 自分はまだ置ける → 手番は変えない（パス）
      next = color;
      passed = true;
    } else {
      // 両方置けない → ゲーム終了
      gameOver = true;
      // 勝敗判定
      let bCount = 0;
      let wCount = 0;
      board.forEach(c => {
        if (c === 'B') bCount++;
        if (c === 'W') wCount++;
      });
      if (bCount > wCount) winner = 'B';
      else if (wCount > bCount) winner = 'W';
      else winner = 'D'; // draw
    }
  }

  room.current = next;

  return {
    ok: true,
    flips,
    next,
    passed,
    gameOver,
    winner,
  };
}

io.on("connection", (socket) => {
  console.log("connected:", socket.id);

  socket.on("joinRoom", ({ roomId }) => {
    if (!roomId) return;

    if (!rooms[roomId]) {
      rooms[roomId] = {
        board: createInitialBoard(),
        current: 'B',
        players: {},
      };
    }

    const room = rooms[roomId];
    const players = room.players;

    // 既に色が割り当て済みか確認
    let myColor = null;
    const existingColors = Object.values(players);

    if (!existingColors.includes('B')) {
      myColor = 'B';
    } else if (!existingColors.includes('W')) {
      myColor = 'W';
    } else {
      // 2人埋まっている → 観戦扱いにしてもいいが、ここでは拒否
      socket.emit("joinError", { message: "この部屋は満員です（2人まで）" });
      return;
    }

    players[socket.id] = myColor;
    socket.join(roomId);

    console.log(`room ${roomId}: ${socket.id} as ${myColor}`);

    socket.emit("joined", {
      roomId,
      color: myColor,
      board: room.board,
      current: room.current,
    });

    // 相手側（もう1人）がいれば、盤面を再送
    socket.to(roomId).emit("state", {
      board: room.board,
      current: room.current,
    });
  });

  socket.on("placeDisk", ({ roomId, x, y }) => {
    const room = rooms[roomId];
    if (!room) return;

    const color = room.players[socket.id];
    if (!color) {
      socket.emit("actionError", { message: "プレイヤーとして登録されていません" });
      return;
    }

    if (room.current !== color) {
      socket.emit("actionError", { message: "あなたの番ではありません" });
      return;
    }

    const result = applyMove(room, color, x, y);
    if (!result.ok) {
      socket.emit("actionError", { message: result.reason });
      return;
    }

    // 部屋の全員に新しい状態を送る
    io.to(roomId).emit("state", {
      board: room.board,
      current: room.current,
      lastMove: { x, y, color },
      passed: result.passed,
      gameOver: result.gameOver,
      winner: result.winner,
    });
  });

  socket.on("disconnect", () => {
    // 部屋から抜けたプレイヤーを掃除
    for (const [roomId, room] of Object.entries(rooms)) {
      if (room.players[socket.id]) {
        delete room.players[socket.id];
        socket.to(roomId).emit("message", "相手が切断しました");
      }
    }
    console.log("disconnected:", socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log("listening on http://localhost:" + PORT);
});
