// Curated Grandmaster Opening Book keyed by FEN4 (piece placement + side + castling + ep).
// Playing multiple moves per mainline builds a transposition-aware opening DAG so
// transpositions (e.g., QGD <-> Catalan, Sicilian <-> English) hit the book automatically.

import { Board } from "./board.ts";
import { START_FEN } from "./types.ts";

interface BookEntry {
  moves: string[];
  weights: number[];
}

const BOOK = new Map<string, BookEntry>();

// Strong GM repertoire lines (both White and Black coverage across major families)
const LINES: Array<[string[], number]> = [
  // --- 1. e4 e5 ---
  // Ruy Lopez (Morphy Defense, Closed / Berlin / Marshall)
  [["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7", "Re1", "b5", "Bb3", "d6", "c3", "O-O"], 10],
  [["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7", "Re1", "b5", "Bb3", "O-O", "c3", "d5"], 6],
  [["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7", "Re1", "b5", "Bb3", "O-O", "h3", "Bb7", "d3"], 7],
  [["e4", "e5", "Nf3", "Nc6", "Bb5", "Nf6", "O-O", "Nxe4", "d4", "Nd6", "Bxc6", "dxc6", "dxe5", "Nf5", "Qxd8+", "Kxd8"], 8],
  [["e4", "e5", "Nf3", "Nc6", "Bb5", "Nf6", "d3", "Bc5", "c3", "O-O", "O-O", "d6"], 7],
  [["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "d3", "b5", "Bb3", "Be7"], 6],

  // Italian Game (Giuoco Piano / Pianissimo / Two Knights)
  [["e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "c3", "Nf6", "d3", "d6", "O-O", "O-O", "Re1", "a6"], 9],
  [["e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "c3", "Nf6", "d4", "exd4", "cxd4", "Bb4+", "Bd2", "Bxd2+", "Nbxd2", "d5"], 7],
  [["e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "d3", "Nf6", "O-O", "d6", "c3", "a5", "Re1", "O-O"], 8],
  [["e4", "e5", "Nf3", "Nc6", "Bc4", "Nf6", "d3", "Bc5", "c3", "d6", "O-O", "a6"], 7],
  [["e4", "e5", "Nf3", "Nc6", "Bc4", "Nf6", "d3", "Be7", "O-O", "O-O", "Re1", "d6"], 5],

  // Scotch Game
  [["e4", "e5", "Nf3", "Nc6", "d4", "exd4", "Nxd4", "Nf6", "Nxc6", "bxc6", "e5", "Qe7", "Qe2", "Nd5"], 6],
  [["e4", "e5", "Nf3", "Nc6", "d4", "exd4", "Nxd4", "Bc5", "Be3", "Qf6", "c3", "Nge7"], 6],

  // Petrov Defense
  [["e4", "e5", "Nf3", "Nf6", "Nxe5", "d6", "Nf3", "Nxe4", "d4", "d5", "Bd3", "Nc6", "O-O", "Be7"], 7],
  [["e4", "e5", "Nf3", "Nf6", "Nxe5", "d6", "Nf3", "Nxe4", "Nc3", "Nxc3", "dxc3", "Be7", "Be3", "O-O"], 5],

  // --- 1. e4 c5 (Sicilian) ---
  // Najdorf
  [["e4", "c5", "Nf3", "d6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "a6", "Be3", "e5", "Nb3", "Be6", "f3"], 9],
  [["e4", "c5", "Nf3", "d6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "a6", "Bg5", "e6", "f4", "Be7", "Qf3"], 7],
  [["e4", "c5", "Nf3", "d6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "a6", "Be2", "e5", "Nb3", "Be7", "O-O", "O-O"], 8],
  [["e4", "c5", "Nf3", "d6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "a6", "h3", "e5", "Nde2", "h5"], 6],
  // Rossolimo / Moscow
  [["e4", "c5", "Nf3", "Nc6", "Bb5", "g6", "O-O", "Bg7", "Re1", "Nf6", "c3", "O-O"], 7],
  [["e4", "c5", "Nf3", "Nc6", "Bb5", "e6", "O-O", "Nge7", "c3", "a6", "Ba4", "b5", "Bc2", "d5"], 6],
  [["e4", "c5", "Nf3", "d6", "Bb5+", "Bd7", "Bxd7+", "Qxd7", "O-O", "Nc6", "c3", "Nf6", "Re1", "e6"], 6],
  // Sveshnikov
  [["e4", "c5", "Nf3", "Nc6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "e5", "Ndb5", "d6", "Bg5", "a6", "Na3", "b5"], 7],
  // Classical / Dragon / Kan / Taimanov
  [["e4", "c5", "Nf3", "Nc6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "d6", "Bg5", "e6", "Qd2", "a6"], 5],
  [["e4", "c5", "Nf3", "e6", "d4", "cxd4", "Nxd4", "Nc6", "Nc3", "Qc7", "Be3", "a6", "Qd2", "Nf6"], 6],
  [["e4", "c5", "Nf3", "e6", "d4", "cxd4", "Nxd4", "a6", "Bd3", "Nf6", "O-O", "Qc7"], 5],
  [["e4", "c5", "Nf3", "d6", "d4", "cxd4", "Nxd4", "Nf6", "Nc3", "g6", "Be3", "Bg7", "f3", "O-O", "Qd2", "Nc6"], 5],
  // Alapin
  [["e4", "c5", "c3", "Nf6", "e5", "Nd5", "d4", "cxd4", "Nf3", "Nc6", "cxd4", "d6"], 4],

  // --- 1. e4 e6 (French) ---
  [["e4", "e6", "d4", "d5", "Nc3", "Nf6", "e5", "Nfd7", "f4", "c5", "Nf3", "Nc6", "Be3"], 7],
  [["e4", "e6", "d4", "d5", "Nc3", "Bb4", "e5", "c5", "a3", "Bxc3+", "bxc3", "Ne7", "Qg4"], 6],
  [["e4", "e6", "d4", "d5", "Nd2", "c5", "exd5", "Qxd5", "Ngf3", "cxd4", "Bc4", "Qd6"], 5],
  [["e4", "e6", "d4", "d5", "e5", "c5", "c3", "Nc6", "Nf3", "Qb6", "a3"], 5],

  // --- 1. e4 c6 (Caro-Kann) ---
  [["e4", "c6", "d4", "d5", "Nc3", "dxe4", "Nxe4", "Bf5", "Ng3", "Bg6", "h4", "h6", "Nf3", "Nd7"], 8],
  [["e4", "c6", "d4", "d5", "e5", "Bf5", "Nf3", "e6", "Be2", "c5", "Be3", "Qb6"], 7],
  [["e4", "c6", "d4", "d5", "exd5", "cxd5", "Bd3", "Nc6", "c3", "Nf6", "Bf4", "Bg4"], 6],

  // --- 1. e4 d5 (Scandinavian) / Pirc / Alekhine ---
  [["e4", "d5", "exd5", "Qxd5", "Nc3", "Qa5", "d4", "Nf6", "Nf3", "Bf5", "Bc4", "e6"], 5],
  [["e4", "d6", "d4", "Nf6", "Nc3", "g6", "Nf3", "Bg7", "Be2", "O-O", "O-O"], 5],

  // --- 1. d4 d5 (QGD / Slav / Semi-Slav / QGA / Catalan) ---
  [["d4", "d5", "c4", "e6", "Nc3", "Nf6", "cxd5", "exd5", "Bg5", "c6", "e3", "Be7", "Bd3"], 9],
  [["d4", "d5", "c4", "e6", "Nf3", "Nf6", "Nc3", "Be7", "Bf4", "O-O", "e3", "c5"], 8],
  [["d4", "d5", "c4", "e6", "Nf3", "Nf6", "g3", "Be7", "Bg2", "O-O", "O-O", "dxc4", "Qc2"], 9],
  [["d4", "d5", "c4", "e6", "Nf3", "Nf6", "g3", "dxc4", "Bg2", "a6", "O-O", "Nc6"], 6],
  [["d4", "d5", "c4", "c6", "Nf3", "Nf6", "Nc3", "e6", "e3", "Nbd7", "Bd3", "dxc4", "Bxc4", "b5"], 7],
  [["d4", "d5", "c4", "c6", "Nf3", "Nf6", "Nc3", "dxc4", "a4", "Bf5", "e3", "e6", "Bxc4", "Bb4"], 7],
  [["d4", "d5", "c4", "dxc4", "Nf3", "Nf6", "e3", "e6", "Bxc4", "c5", "O-O", "a6"], 6],
  [["d4", "d5", "Bf4", "Nf6", "e3", "c5", "c3", "Nc6", "Nd2", "Bf5", "Ngf3", "e6"], 5],

  // --- 1. d4 Nf6 ---
  // Nimzo-Indian
  [["d4", "Nf6", "c4", "e6", "Nc3", "Bb4", "e3", "O-O", "Bd3", "d5", "Nf3", "c5", "O-O"], 8],
  [["d4", "Nf6", "c4", "e6", "Nc3", "Bb4", "Qc2", "O-O", "a3", "Bxc3+", "Qxc3", "b6"], 7],
  [["d4", "Nf6", "c4", "e6", "Nc3", "Bb4", "f3", "d5", "a3", "Bxc3+", "bxc3", "c5"], 5],
  // Queen's Indian / Bogo-Indian
  [["d4", "Nf6", "c4", "e6", "Nf3", "b6", "g3", "Ba6", "b3", "Bb4+", "Bd2", "Be7", "Bg2", "c6"], 6],
  [["d4", "Nf6", "c4", "e6", "Nf3", "d5", "Nc3", "Bb4", "cxd5", "exd5", "Bg5", "h6", "Bh4"], 7],
  // Grünfeld
  [["d4", "Nf6", "c4", "g6", "Nc3", "d5", "cxd5", "Nxd5", "e4", "Nxc3", "bxc3", "Bg7", "Nf3", "c5"], 8],
  [["d4", "Nf6", "c4", "g6", "Nc3", "d5", "Nf3", "Bg7", "Qb3", "dxc4", "Qxc4", "O-O", "e4"], 6],
  // King's Indian
  [["d4", "Nf6", "c4", "g6", "Nc3", "Bg7", "e4", "d6", "Nf3", "O-O", "Be2", "e5", "O-O", "Nc6", "d5", "Ne7"], 8],
  [["d4", "Nf6", "c4", "g6", "Nc3", "Bg7", "e4", "d6", "f3", "O-O", "Be3", "e5", "d5", "Nh5"], 5],
  // Benoni
  [["d4", "Nf6", "c4", "c5", "d5", "e6", "Nc3", "exd5", "cxd5", "d6", "e4", "g6", "Nf3", "Bg7"], 5],

  // --- 1. c4 (English) & 1. Nf3 (Reti) ---
  [["c4", "e5", "Nc3", "Nf6", "Nf3", "Nc6", "g3", "Bb4", "Bg2", "O-O", "O-O", "e4"], 7],
  [["c4", "e5", "g3", "Nf6", "Bg2", "d5", "cxd5", "Nxd5", "Nc3", "Nb6", "Nf3", "Nc6"], 6],
  [["c4", "Nf6", "Nc3", "e5", "Nf3", "Nc6", "e3", "Bb4", "Qc2", "Bxc3", "Qxc3", "Qe7"], 5],
  [["Nf3", "d5", "d4", "Nf6", "c4", "e6", "g3", "Be7", "Bg2", "O-O", "O-O", "dxc4"], 7],
  [["Nf3", "Nf6", "c4", "g6", "Nc3", "Bg7", "e4", "d6", "d4", "O-O", "Be2", "e5"], 6],
];

// Build book map once at module load
(function buildBook() {
  const b = new Board();
  for (let i = 0; i < LINES.length; i++) {
    const [moves, weight] = LINES[i];
    b.parseFen(START_FEN);
    for (let j = 0; j < moves.length; j++) {
      const san = moves[j];
      const key = b.toFen4();
      const m = b.sanToMove(san);
      if (m === 0) break;
      const uci = b.moveToUci(m);
      let entry = BOOK.get(key);
      if (!entry) {
        entry = { moves: [], weights: [] };
        BOOK.set(key, entry);
      }
      const existing = entry.moves.indexOf(uci);
      if (existing >= 0) {
        entry.weights[existing] += weight;
      } else {
        entry.moves.push(uci);
        entry.weights.push(weight);
      }
      if (!b.makeMove(m)) break;
    }
  }
})();

export function probeBook(board: Board, rng: () => number): number {
  const key = board.toFen4();
  const entry = BOOK.get(key);
  if (!entry || entry.moves.length === 0) return 0;

  let total = 0;
  for (let i = 0; i < entry.weights.length; i++) total += entry.weights[i];
  let r = rng() * total;
  let chosen = entry.moves[0];
  for (let i = 0; i < entry.moves.length; i++) {
    r -= entry.weights[i];
    if (r <= 0) {
      chosen = entry.moves[i];
      break;
    }
  }

  const legal = board.generateLegalMoves();
  for (let i = 0; i < legal.length; i++) {
    if (board.moveToUci(legal[i]) === chosen) return legal[i];
  }
  return 0;
}

export function bookSize(): number {
  return BOOK.size;
}
