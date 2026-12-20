// Astra — one game per process, JSON lines on stdin/stdout. Run with Node 22.18+.
import { createInterface } from 'node:readline';

// A padded board keeps even knight jumps in bounds. White advances by 16.
const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6, BLACK = 8, WALL = 16;
const A1 = 36, E1 = A1 + 4, A8 = A1 + 112, E8 = A8 + 4;
const MAX = 100, STRIDE = 256, EP = 1 << 27, CASTLE = 1 << 28;
const names = ' PNBRQK  pnbrqk';
const leaps = [-33,-31,-18,-14,14,18,31,33];
const rays = [15,-15,17,-17,1,-1,16,-16];
const steps = [[],[],leaps,rays.slice(0,4),rays.slice(4),rays,rays];
const phaseValue = [0,0,1,1,2,4,0];
const value = [0,100,320,335,510,990,20000];
const rank = (s: number) => (s - A1) >> 4;
const file = (s: number) => (s - A1) & 15;
const relative = (s: number, c: number) => c ? 7 - rank(s) : rank(s);
const square = (s: number) => 'abcdefgh'[file(s)] + (rank(s) + 1);
const distance = (a: number, b: number) => Math.max(Math.abs(file(a)-file(b)), Math.abs(rank(a)-rank(b)));
const dest = (m: number) => (m >> 8) & 255;
const piece = (m: number) => (m >> 16) & 15;
const victim = (m: number) => (m >> 20) & 15;
const promo = (m: number) => (m >> 24) & 7;
const noisy = (m: number) => m & 0x7f00000;
const pack = (mg: number, eg: number) => (eg << 16) + mg | 0;
const mg = (score: number) => score << 16 >> 16;
const eg = (score: number) => (score + 32768) >> 16;
const ints = (len: number) => new Int32Array(len);
const board = ints(192), kings = ints(9), count = ints(16), rightsMask = ints(192);
// Stable slots avoid having to sort or reconstruct piece lists on undo.
const location = ints(32), slot = ints(192), end = ints(9);
const pst = ints(4096), key = ints(4096), lock = ints(4096);
const moves = ints(MAX*STRIDE), scores = ints(MAX*STRIDE), path = ints(MAX);
const oldCastle = ints(MAX), oldEp = ints(MAX), oldClock = ints(MAX), oldSlot = ints(MAX);
const oldScore = ints(MAX), oldHash = ints(MAX), oldLock = ints(MAX), oldPawn = ints(MAX);
let side = 0, castle = 0, ep = 0, clock = 0, phase = 0, baseScore = 0;
let hash = 0, signature = 0, pawnHash = 0;
let stream = 0x789135d;
function randomKey() {
    stream ^= stream << 13;
    stream ^= stream >>> 17;
    stream ^= stream << 5;
    return stream;
}
for (let i = 0; i < key.length; i++) {
    key[i] = randomKey(); lock[i] = randomKey();
}
rightsMask.fill(15);
rightsMask[A1] = 13; rightsMask[A1+7] = 14; rightsMask[E1] = 12;
rightsMask[A8] = 7; rightsMask[A8+7] = 11; rightsMask[E8] = 3;
// Piece-square terms include material. The high half of each word holds the endgame.
for (const c of [0,BLACK]) for (let i = 0; i < 64; i++) {
    const s = A1 + (i & 7) + (i >> 3)*16, r = relative(s,c), f = file(s);
    const x = Math.min(f,7-f), y = Math.min(r,7-r), center = x+y;
    const put = (t: number, a: number, b: number) => {
        pst[((t|c)<<8)+s] = (c ? -1 : 1)*pack(a,b);
    };
    put(P, 93 + [0,0,-3,2,11,23,62,0][r] + [2,5,0,-6,-6,2,7,4][f]
          + (x >= 2 ? [0,-6,7,16,17,14,3,0][r] + (x===3 ? 7 : 0) : 0),
        121 + [0,4,0,0,8,23,54,0][r] - 3*x);
    put(N, 280 + 10*x + 7*y + [0,5,14,21,27,29,12,-9][r] - (!x ? 17 : 0) - (!center ? 35 : 0),
        267 + 10*center + (r >= 2 && r <= 5 ? 5 : 0));
    put(B, 321 + 4*center + (x === y ? 8 : 0) + (x===1 && r===1 ? 12 : 0) - (!r ? 11 : 0),
        318 + 4*center);
    put(R, 489 + 3*x + (r===6 ? 17 : 0) - (!x && r < 2 ? 7 : 0), 530 + 2*center + 2*r);
    put(Q, 987 + 2*x - (r > 2 ? 7 : 0) - (!x ? 5 : 0), 959 + 6*center);
    put(K, [22,39,17,-32,-16,-15,40,25][f] - [0,14,39,53,56,47,37,25][r],
        13*center - 41 + (r >= 2 && r <= 5 ? 7 : 0));
}

function load(fen: string, turn: string) {
    const [placement,,rights,target,half] = fen.split(' ');
    board.fill(WALL); location.fill(0); count.fill(0);
    end[0] = 0; end[BLACK] = 16;
    side = turn[0] === 'b' ? BLACK : 0;
    castle = 0;
    for (let i=0; i<4; i++) if (rights?.includes('KQkq'[i])) castle |= 1<<i;
    ep = target && target !== '-' ? A1 + target.charCodeAt(0)-97 + 16*(+target[1]-1) : 0;
    clock = Number(half) || 0;
    hash = key[castle] ^ key[ep+32] ^ (side ? key[16] : 0);
    signature = lock[castle] ^ lock[ep+32] ^ (side ? lock[16] : 0);
    baseScore = phase = pawnHash = 0;
    let s = A8;
    for (const ch of placement) {
        if (ch === '/') { s -= 24; continue; }
        const p = names.indexOf(ch);
        if (p < 0) {
            for (let n = +ch; n; n--) board[s++] = 0;
            continue;
        }
        board[s] = p;
        const c = p & BLACK, t = p & 7, idx = (p<<8)+s;
        location[slot[s] = end[c]++] = s;
        if (t === K) kings[c] = s;
        if (t === P) pawnHash ^= key[idx];
        phase += phaseValue[t]; count[p]++;
        baseScore += pst[idx]; hash ^= key[idx]; signature ^= lock[idx];
        s++;
    }
}

function attacked(s: number, by: number): boolean {
    const back = by ? s+16 : s-16;
    if (board[back-1] === (by|P) || board[back+1] === (by|P)) return true;
    if (count[by|N]) {
        for (let i=0; i<8; i++) if (board[s+leaps[i]] === (by|N)) return true;
    }
    for (let i=0; i<8; i++) {
        const d = rays[i];
        let j = s+d, p = board[j];
        if (p === (by|K)) return true;
        while (!p) { j += d; p = board[j]; }
        if (p === (by|Q) || p === (by|(i<4 ? B : R))) return true;
    }
    return false;
}

// Pseudo-legal moves encode source, destination, both pieces, promotion and flags.
function generate(ply: number, tactical: boolean): number {
    let n = ply*STRIDE;
    const us = side, them = us^BLACK, dir = us ? -16 : 16;
    for (let i = us*2; i < end[us]; i++) {
        const a = location[i];
        if (!a) continue;
        const p = board[a], t = p&7, prefix = a | (p<<16);
        if (t === P) {
            const b = a+dir, promotion = rank(b) === (us ? 0 : 7);
            if (!board[b]) {
                if (promotion) {
                    for (let pr=Q; pr>=N; pr--) moves[n++] = prefix | (b<<8) | (pr<<24);
                } else if (!tactical) {
                    moves[n++] = prefix | (b<<8);
                    if (relative(a,us) === 1 && !board[b+dir]) moves[n++] = prefix | ((b+dir)<<8);
                }
            }
            for (let j=b-1; j<=b+1; j+=2) {
                const v = board[j];
                if (v && (v&24) === them) {
                    const m = prefix | (j<<8) | (v<<20);
                    if (promotion) for (let pr=Q; pr>=N; pr--) moves[n++] = m | (pr<<24);
                    else moves[n++] = m;
                } else if (j === ep && !v && board[j-dir] === (them|P)) {
                    moves[n++] = prefix | (j<<8) | ((them|P)<<20) | EP;
                }
            }
        } else {
            const dirs = steps[t], slide = t !== N && t !== K;
            for (let k=0; k<dirs.length; k++) {
                const d = dirs[k];
                let j=a+d;
                while (!board[j]) {
                    if (!tactical) moves[n++] = prefix | (j<<8);
                    if (!slide) break;
                    j += d;
                }
                const v = board[j];
                if (v && (v&24) === them) moves[n++] = prefix | (j<<8) | (v<<20);
            }
            if (t === K && !tactical && castle && a === (us ? E8 : E1)) {
                const rights = us ? (castle>>2) : castle;
                if ((rights&3) && !attacked(a,them)) {
                    if ((rights&1) && !board[a+1] && !board[a+2] && board[a+3]===(R|us) && !attacked(a+1,them))
                        moves[n++] = prefix | ((a+2)<<8) | CASTLE;
                    if ((rights&2) && !board[a-1] && !board[a-2] && !board[a-3] && board[a-4]===(R|us) && !attacked(a-1,them))
                        moves[n++] = prefix | ((a-2)<<8) | CASTLE;
                }
            }
        }
    }
    return n;
}

function shift(a: number, b: number, p: number) {
    board[a] = 0; board[b] = p;
    location[slot[b] = slot[a]] = b;
}
function save(ply: number) {
    oldCastle[ply] = castle; oldEp[ply] = ep; oldClock[ply] = clock;
    oldHash[ply] = hash; oldLock[ply] = signature; oldScore[ply] = baseScore; oldPawn[ply] = pawnHash;
}
function restore(ply: number) {
    castle = oldCastle[ply]; ep = oldEp[ply]; clock = oldClock[ply];
    hash = oldHash[ply]; signature = oldLock[ply]; baseScore = oldScore[ply]; pawnHash = oldPawn[ply];
    side ^= BLACK;
}
function make(m: number, ply: number) {
    save(ply);
    const a = m&255, b = dest(m), p = piece(m), v = victim(m), pr = promo(m), t = p&7;
    const start = (p<<8)+a, finish = ((pr ? side|pr : p)<<8)+b;
    const nextCastle = castle & rightsMask[a] & rightsMask[b];
    const nextEp = t===P && Math.abs(a-b)===32 ? (a+b)>>1 : 0;
    hash ^= key[16]^key[start]^key[finish]^key[castle]^key[nextCastle]^key[ep+32]^key[nextEp+32];
    signature ^= lock[16]^lock[start]^lock[finish]^lock[castle]^lock[nextCastle]^lock[ep+32]^lock[nextEp+32];
    castle = nextCastle; ep = nextEp; clock = v || t===P ? 0 : clock+1;
    baseScore += pst[finish]-pst[start];
    if (v) {
        const sq = m&EP ? (a&240)|(b&15) : b, idx = (v<<8)+sq;
        location[oldSlot[ply] = slot[sq]] = 0; board[sq] = 0;
        phase -= phaseValue[v&7]; count[v]--;
        baseScore -= pst[idx]; hash ^= key[idx]; signature ^= lock[idx];
        if ((v&7) === P) pawnHash ^= key[idx];
    }
    shift(a,b,pr ? side|pr : p);
    if (t === P) {
        pawnHash ^= key[start];
        if (pr) { count[p]--; count[side|pr]++; phase += phaseValue[pr]; }
        else pawnHash ^= key[finish];
    } else if (t === K) {
        kings[side] = b;
        if (m&CASTLE) {
            const x = b>a ? b+1 : b-2, y = (a+b)>>1, rook = (side|R)<<8;
            shift(x,y,side|R);
            baseScore += pst[rook+y]-pst[rook+x];
            hash ^= key[rook+x]^key[rook+y]; signature ^= lock[rook+x]^lock[rook+y];
        }
    }
    side ^= BLACK;
}
function undo(m: number, ply: number) {
    restore(ply);
    const a=m&255, b=dest(m), p=piece(m), v=victim(m), pr=promo(m);
    shift(b,a,p);
    if (v) {
        const sq = m&EP ? (a&240)|(b&15) : b;
        board[sq] = v; location[slot[sq] = oldSlot[ply]] = sq;
        phase += phaseValue[v&7]; count[v]++;
    }
    if (pr) { count[p]++; count[side|pr]--; phase -= phaseValue[pr]; }
    if ((p&7) === K) {
        kings[side] = a;
        if (m&CASTLE) shift((a+b)>>1,b>a ? b+1 : b-2,side|R);
    }
}

// Pawn cache: store the static score, open files, and the squares of passers.
// Blockades and king races are deliberately evaluated outside the cache.
const pawnKeys = ints(16384), pawnScores = ints(16384), files = ints(16384);
const correction = ints(32768);
const passers = new Uint8Array(16384*18), pawnFiles = ints(32);
const passed = [0,pack(2,6),pack(5,11),pack(11,19),pack(21,38),pack(39,68),pack(62,105)];
function pawnStructure(id: number) {
    pawnFiles.fill(0);
    let mask = 0, score = 0, np = 0;
    for (let c=0; c<=BLACK; c+=8) {
        for (let i=c*2; i<end[c]; i++) {
            const a = location[i];
            if (board[a] !== (c|P)) continue;
            const f = file(a);
            pawnFiles[16*(c>>3)+f+1] |= 1<<rank(a);
            mask |= 1<<(c+f);
        }
    }
    for (let c=0; c<=BLACK; c+=8) {
        let bonus = 0;
        const p = P|c, dir = c ? -16 : 16;
        for (let i=c*2; i<end[c]; i++) {
            const a = location[i];
            if (board[a] !== p) continue;
            const f = file(a)+1+2*c, other = f^16, r = relative(a,c);
            const ahead = c ? (1<<rank(a))-1 : -2<<rank(a);
            const adjacent = pawnFiles[f-1]|pawnFiles[f+1];
            const doubled = pawnFiles[f]&ahead, opposed = pawnFiles[other]&ahead;
            const support = board[a-dir-1]===p || board[a-dir+1]===p;
            const phalanx = board[a-1]===p || board[a+1]===p;
            if (doubled) bonus -= pack(10,19);
            if (!adjacent) bonus -= opposed ? pack(10,12) : pack(17,16);
            else if (!(adjacent & ~ahead) && (board[a+dir*2-1]===(p^8) || board[a+dir*2+1]===(p^8)))
                bonus -= opposed ? pack(8,9) : pack(15,12);
            if (support || phalanx) bonus += pack(3+r*2, r*r-3);
            if (!doubled && !opposed && !((pawnFiles[other-1]|pawnFiles[other+1])&ahead)) {
                passers[id*18 + 1 + np++] = a;
                bonus += passed[r];
            }
        }
        score += c ? -bonus : bonus;
    }
    passers[id*18] = np; pawnKeys[id] = pawnHash;
    files[id] = mask; pawnScores[id] = score;
}

const zone = new Uint8Array(192*192);
for (let i=A1; i<=A8+7; i++) for (let j=A1; j<=A8+7; j++)
    zone[i*192+j] = +(distance(i,j)<=1);
const mobility = [[],[],
    [-42,-27,-14,-4,4,11,16,20,23].map(x=>pack(x,x)),
    [-35,-22,-12,-4,4,9,14,18,22,25,28,30,31,32].map(x=>pack(x,x+2)),
    [-24,-15,-10,-6,-2,2,5,8,11,14,17,19,21,23,24].map(x=>pack(x,2*x)),
    Array.from({length:28},(_,i)=>pack(Math.min(15,2*i-15),3*i-27))];
const force = [0,0,3,3,4,6];
const attacks = ints(384), danger = ints(9);
const undefended = [0,pack(8,12),pack(26,23),pack(26,23),pack(33,32),pack(40,37)];
// Bit masks distinguish pawn / minor / rook / queen / king defenders.
function evaluate(): number {
    const id = pawnHash&16383;
    if (pawnKeys[id] !== pawnHash) pawnStructure(id);
    let total = baseScore + pawnScores[id];
    const open = files[id];
    attacks.fill(0);
    for (let c=0; c<=BLACK; c+=8) {
        const off = c*24, d = (c ? -16 : 16) + off;
        for (let i=2*c; i<end[c]; i++) {
            const a = location[i];
            if (board[a] === (P|c)) { attacks[d+a-1] = 1; attacks[d+a+1] = 1; }
        }
        for (let j=0; j<8; j++) attacks[off+kings[c]+rays[j]] |= 16;
    }
    for (let c=0; c<=BLACK; c+=8) {
        const them = c^8, king = kings[c], enemy = kings[them];
        const own = 24*c, opp = 24*them, area = enemy*192, dir = c ? -16 : 16;
        let bonus = count[c|B] >= 2 ? pack(32,53) : 0;
        let attackers = 0, pressure = 0;
        const ourFiles = open >> c, theirFiles = open >> them;
        for (let i=c*2; i<end[c]; i++) {
            const a = location[i], t = board[a]&7;
            if (t<N || t===K) continue;
            const dirs = steps[t], bit = t===N ? 2 : 1<<(t-2);
            let mob = 0, hits = 0;
            for (let k=0; k<dirs.length; k++) {
                const d = dirs[k];
                for (let j=a+d; board[j]!==WALL; j+=d) {
                    const v = board[j];
                    attacks[own+j] |= bit;
                    if (!(attacks[opp+j]&1)) {
                        hits += zone[area+j];
                        if (!v || (v&8)===them) mob++;
                    }
                    if (v || t===N) break;
                }
            }
            bonus += mobility[t][mob];
            if (hits) { attackers++; pressure += force[t] + hits*2; }
            if (t===R) {
                const f = 1<<file(a);
                if (!(ourFiles & f)) bonus += (theirFiles & f) ? pack(13,6) : pack(26,11);
                if (relative(a,c)===6 && relative(enemy,c)>=6) bonus += pack(11,23);
                if (mob<=3 && rank(a)===rank(king) && (file(king)<4 ? a<king : a>king)) bonus -= pack(28,5);
            } else if (t<=B) {
                if (board[a+dir]===(P|c)) bonus += pack(9,4);
                const r = relative(a,c);
                if (r>=3 && r<=5 && (attacks[own+a]&1) && !(attacks[opp+a]&1)) {
                    bonus += t===N ? pack(25,13) : pack(11,8);
                }
            }
        }
        danger[them] = attackers >= 2 ? pressure + 3*attackers : pressure>>1;
        total += c ? -bonus : bonus;
    }
    for (let c=0; c<=BLACK; c+=8) {
        const them = c^8, own = 24*c, opp = 24*them, king = kings[c];
        let penalty = 0;
        if (phase > 6) {
            const dir = c ? -16 : 16;
            let exposure = 0, weak = 0;
            for (let a=king-1; a<=king+1; a++) {
                if (board[a]===WALL) continue;
                if (board[a+dir] !== (P|c)) {
                    exposure += board[a+2*dir]===(P|c) ? 5 : 13;
                    if (!(open & (1<<(file(a)+them)))) exposure += 7;
                    if (board[a+2*dir]===(P|them) || board[a+3*dir]===(P|them)) exposure += 6;
                }
            }
            for (let j=0; j<8; j++) {
                const s = king+rays[j];
                if (attacks[opp+s] && !(attacks[own+s]&15)) weak++;
            }
            const dangerScore = danger[c]+weak*3;
            const safety = exposure + Math.min(280,(dangerScore*(dangerScore+exposure/3)/6)|0);
            penalty += count[them|Q] ? safety : safety>>2;
        }
        for (let i=2*c; i<end[c]; i++) {
            const a = location[i], t = board[a]&7;
            if (!a || t===K) continue;
            const threats = attacks[opp+a], guard = attacks[own+a];
            if (threats) {
                if (!guard) penalty += undefended[t];
                if (t>P && (threats&1)) penalty += pack(29,27);
                else if (t>=R && (threats&2)) penalty += pack(23,21);
                else if (t===Q && (threats&4)) penalty += pack(16,18);
            } else if (!guard && (t===N || t===B)) penalty += pack(6,5);
        }
        total += c ? penalty : -penalty;
    }
    for (let i=passers[id*18]; i>0; i--) {
        const a = passers[id*18+i], c = board[a]&8, r = relative(a,c);
        if (r < 3) continue;
        const b = a + (c ? -16 : 16), us = distance(kings[c],b), them = distance(kings[c^8],b);
        let bonus = (them*5-us*3-4)*(r-2);
        if (!board[b]) {
            bonus += (attacks[(c^8)*24+b] ? 2 : 10)*(r-2);
            if (!phase && distance(kings[c^8],a+(c ? -16 : 16)*(7-r)) > 7-r + +(side!==c)) bonus += 280;
        } else bonus -= 8*(r-2);
        total += c ? -pack(0,bonus) : pack(0,bonus);
    }
    const blend = Math.min(24,phase);
    let white = (mg(total)*blend + eg(total)*(24-blend))/24;
    if (phase <= 5) {
        const strong = white>0 ? 0 : 8, weak = strong^8;
        if (!count[strong|P]) {
            const power = count[strong|N]+count[strong|B]+2*count[strong|R]+4*count[strong|Q];
            const defense = phase-power;
            if (power<2 || (power===2 && count[strong|N]===2)) white *= 0.08;
            else if (!defense) {
                const k = kings[weak], edge = Math.abs(2*file(k)-7)+Math.abs(2*rank(k)-7);
                white += (strong ? -1 : 1)*(12*edge-19*distance(k,kings[strong]));
            } else if (power-defense <= 1) white *= 0.35;
        }
    }
    return ((side ? -white : white) | 0) + 13;
}

// Exchange test: remove successive least valuable attackers, reopening slider
// lines. Stop as soon as the side to move can guarantee the threshold.
const removed = ints(32);
function leastAttacker(s: number, c: number): number {
    const back = c ? s+16 : s-16;
    if (board[back-1] === (c|P)) return back-1;
    if (board[back+1] === (c|P)) return back+1;
    if (count[c|N]) for (let i=0; i<8; i++) if (board[s+leaps[i]]===(c|N)) return s+leaps[i];
    let best = 0, type = 7;
    for (let i=0; i<8; i++) {
        const d = rays[i];
        let j=s+d;
        while (!board[j]) j+=d;
        const p=board[j], t=p&7;
        if ((p&24)!==c || t>=type) continue;
        if (t===(i<4 ? B : R) || t===Q || (t===K && j===s+d)) {
            if (t===B) return j;
            best = j; type = t;
        }
    }
    return best;
}
function see(m: number, threshold: number): boolean {
    if (m&(EP|CASTLE) || promo(m)) return true;
    const a=m&255, b=dest(m);
    let balance = value[victim(m)&7]-threshold;
    if (balance < 0) return false;
    balance -= value[piece(m)&7];
    if (balance >= 0) return true;
    let n = 0, c = side^8;
    board[a] = 0;
    while (true) {
        const x = leastAttacker(b,c);
        if (!x) break;
        const p = board[x];
        removed[n++] = (p<<8)|x;
        board[x] = 0; c ^= 8;
        balance = -balance - 1 - value[p&7];
        if ((p&7)===K) {
            if (attacked(b,c)) c ^= 8;
            break;
        }
        if (balance>=0) break;
    }
    while (n) { const entry=removed[--n]; board[entry&255]=entry>>8; }
    board[a]=piece(m);
    return c!==side;
}

const MATE = 30000, WIN = MATE-MAX, INF = 32000;
const EXACT = 1, LOWER = 2, UPPER = 3, MASK = (1<<20)-1;
const ttLock = ints(MASK+1), ttMove = ints(MASK+1);
const ttScore = new Int16Array(MASK+1), ttEval = new Int16Array(MASK+1);
const ttDepth = new Uint8Array(MASK+1), ttBound = new Uint8Array(MASK+1), ttAge = new Uint8Array(MASK+1);
let age = 0;
function store(ply: number, depth: number, bound: number, score: number, move: number, evaluation: number) {
    const id = hash&MASK;
    const same = ttLock[id]===signature;
    if (ttAge[id]===age && ttDepth[id] > depth + (same ? 3 : 5) && bound!==EXACT) return;
    if (move || !same) ttMove[id]=move;
    ttLock[id]=signature; ttBound[id]=bound; ttDepth[id]=depth; ttAge[id]=age;
    ttScore[id] = score>WIN ? score+ply : score < -WIN ? score-ply : score;
    ttEval[id]=evaluation;
}
function readScore(id: number, ply: number) {
    const score = ttScore[id];
    return score>WIN ? score-ply : score < -WIN ? score+ply : score;
}
const killers = ints(2*MAX), counter = ints(4096), staticEval = ints(MAX);
const history = ints(2*65536), captures = ints(4096*8);
// Continuation history is indexed by the last two piece/destination pairs.
const continuation = new Int16Array(1024*1024);
const compact = (m: number) => (piece(m)<<6) | (rank(dest(m))<<3) | file(dest(m));
const histId = (m: number) => ((piece(m)&8)<<13) | (m&65535);
const pairId = (m: number) => m>>8 & 4095;
const captureId = (m: number) => (pairId(m)<<3) | (victim(m)&7);
const reductions = ints(64*STRIDE);
for (let d=1; d<64; d++) for (let i=1; i<STRIDE; i++)
    reductions[d*STRIDE+i] = Math.floor(0.65 + Math.log(d)*Math.log(i)/2.08);
function adjust(table: Int32Array | Int16Array, id: number, change: number) {
    table[id] += change - (table[id]*Math.abs(change)/16384 | 0);
}
function reward(ply: number, index: number, depth: number) {
    const m = moves[index], prev = ply && path[ply-1];
    const amt = Math.min(1800,35*depth*depth+95*depth);
    if (!noisy(m)) {
        if (killers[2*ply]!==m) {
            killers[2*ply+1]=killers[2*ply]; killers[2*ply]=m;
        }
        if (prev) counter[pairId(prev)]=m;
    }
    for (let i=ply*STRIDE; i<=index; i++) {
        const candidate = moves[i];
        if (!candidate) continue;
        const delta = i===index ? amt : -amt;
        if (noisy(candidate)) adjust(captures,captureId(candidate),delta);
        else if (!noisy(m)) {
            adjust(history,histId(candidate),delta);
            if (prev) adjust(continuation,(compact(prev)<<10)|compact(candidate),delta);
        }
    }
}
function order(ply: number, limit: number, hashMove: number, inQuiescence=false) {
    const prev = ply && path[ply-1], reply = prev && counter[pairId(prev)];
    const base = prev && compact(prev)<<10;
    for (let i=ply*STRIDE; i<limit; i++) {
        const m = moves[i];
        if (m===hashMove) scores[i]=10000000;
        else if (noisy(m)) {
            const gain = value[victim(m)&7]+value[promo(m)];
            scores[i] = (see(m,inQuiescence ? 0 : -40) ? 300000 : -150000) + 64*gain - 80*(piece(m)&7) + captures[captureId(m)];
        } else if (m===killers[ply*2]) scores[i]=150000;
        else if (m===killers[ply*2+1]) scores[i]=140000;
        else if (m===reply) scores[i]=130000;
        else {
            const p=piece(m)<<8;
            const delta = mg(pst[p+dest(m)]-pst[p+(m&255)])*(side ? -1 : 1);
            scores[i] = history[histId(m)] + (prev ? continuation[base|compact(m)] : 0) + 6*delta;
        }
    }
}
function pick(i: number, limit: number): number {
    let best=i;
    for (let j=i+1; j<limit; j++) if (scores[j]>scores[best]) best=j;
    const m=moves[best], score=scores[best];
    moves[best]=moves[i]; scores[best]=scores[i];
    moves[i]=m; scores[i]=score;
    return m;
}

let nodes = 0, deadline = 0, budget = 0, stopped = false;
let rootMove = 0, iterationMove = 0;
const rootMoves: number[] = [], previous: number[] = [];
function stop(): boolean {
    nodes++;
    if (nodes>=budget || (!(nodes&511) && performance.now()>=deadline)) stopped=true;
    return stopped;
}
function canMove(ply: number): boolean {
    const limit=generate(ply,false);
    for (let i=ply*STRIDE; i<limit; i++) {
        const m=moves[i];
        make(m,ply);
        const ok=!attacked(kings[side^8],side);
        undo(m,ply);
        if (ok) return true;
    }
    return false;
}
function draw(ply: number, check: boolean): boolean {
    if (phase<2 && !count[P] && !count[P|8]) return true;
    if (clock>=100) return !check || canMove(ply);
    const min = Math.max(ply-clock,0);
    for (let j=ply-4; j>=min; j-=2) if (oldLock[j]===signature && oldHash[j]===hash) return true;
    if (clock>=ply) {
        for (let i=previous.length-1; i>=0; i--) if (previous[i]===signature) return true;
    }
    return false;
}
function qsearch(alpha: number, beta: number, ply: number, check: boolean): number {
    if (stop() || draw(ply,check)) return 0;
    if (!check && phase<=5 && !count[side|P] && !canMove(ply)) return 0;
    if (ply>=MAX-2) return evaluate();
    const id=hash&MASK, hit=ttLock[id]===signature && ttBound[id]!==0;
    if (hit && beta===alpha+1) {
        const t=readScore(id,ply);
        if (ttBound[id]===EXACT || (ttBound[id]===LOWER ? t>=beta : t<=alpha)) return t;
    }
    const initial = alpha, raw = check ? -INF : hit ? ttEval[id] : evaluate();
    const stand = raw + (correction[(pawnHash&16383)+side*2048]>>7);
    let best = check ? -MATE+ply : stand, bestMove = 0;
    if (!check) {
        if (best>=beta) return best;
        if (best>alpha) alpha=best;
    }
    const limit=generate(ply,!check);
    order(ply,limit,hit ? ttMove[id] : 0,!check);
    for (let i=ply*STRIDE; i<limit; i++) {
        const m=pick(i,limit);
        if (!check && !promo(m)) {
            if (stand+value[victim(m)&7]+175<alpha) continue;
            if (scores[i]<0) break;
        }
        make(m,ply);
        if (attacked(kings[side^8],side)) { undo(m,ply); continue; }
        path[ply]=m;
        const score = -qsearch(-beta,-alpha,ply+1,attacked(kings[side],side^8));
        undo(m,ply);
        if (stopped) return 0;
        if (score>best) {
            best=score; bestMove=m;
            if (score>alpha) {
                alpha=score;
                if (alpha>=beta) break;
            }
        }
    }
    if (!hit || !ttDepth[id]) store(ply,0,best>=beta ? LOWER : best>initial ? EXACT : UPPER,best,bestMove,raw);
    return best;
}

function search(depth: number, alpha: number, beta: number, ply: number, check: boolean, allowNull: boolean, exclude=0): number {
    if (depth<=0) return qsearch(alpha,beta,ply,check);
    if (stop()) return 0;
    if (ply>=MAX-2) return evaluate();
    if (ply) {
        if (draw(ply,check)) return 0;
        alpha=Math.max(alpha,-MATE+ply); beta=Math.min(beta,MATE-ply-1);
        if (alpha>=beta) return alpha;
    }
    const id=hash&MASK, pv=beta-alpha>1;
    const hit=ttLock[id]===signature && ttBound[id]!==0 && !exclude;
    const tt=hit ? readScore(id,ply) : 0;
    const hashMove=!ply ? rootMove : hit ? ttMove[id] : 0;
    if (hit && ply && !pv && ttDepth[id]>=depth && clock<90 &&
        (ttBound[id]===EXACT || (ttBound[id]===LOWER ? tt>=beta : tt<=alpha))) return tt;
    const raw = check ? -INF : hit ? ttEval[id] : evaluate();
    const corr=(pawnHash&16383)+side*2048;
    const adjusted = check ? raw : raw + (correction[corr]>>7);
    staticEval[ply]=adjusted;
    let estimate=adjusted;
    if (hit && !check && (ttBound[id]===EXACT || (ttBound[id]===LOWER ? tt>adjusted : tt<adjusted))) estimate=tt;
    const improving = !check && ply>=2 && adjusted>staticEval[ply-2];
    if (!pv && !check && ply && !exclude && Math.abs(beta)<WIN) {
        if (depth<=7 && estimate-78*depth+45*(+improving)>=beta && estimate<WIN) return (estimate+beta)>>1;
        if (depth<=2 && estimate+230*depth<alpha) {
            const q=qsearch(alpha,beta,ply,false);
            if (stopped || q<=alpha) return q;
        }
        if (allowNull && depth>=3 && estimate>=beta && raw>=beta-30 &&
            count[side|N]+count[side|B]+count[side|R]+count[side|Q]) {
            const reduction=3+((depth/4)|0)+Math.min(3,Math.max(0,(estimate-beta)/190|0));
            save(ply);
            hash ^= key[16]^key[ep+32]^key[32]; signature ^= lock[16]^lock[ep+32]^lock[32];
            ep=0; side^=8; path[ply]=0; clock=0;
            const nullScore=-search(depth-reduction,-beta,1-beta,ply+1,false,false);
            restore(ply);
            if (stopped) return 0;
            if (nullScore>=beta) return nullScore>=WIN ? beta : nullScore;
        }
    }
    if (depth>=5 && !hashMove && !check && !exclude) depth--;
    // Verify a strong hash move by searching alternatives at reduced depth.
    let singular = false;
    if (depth>=7 && ply && hashMove && hit && ttDepth[id]>=depth-3 && ttBound[id]!==UPPER && Math.abs(tt)<WIN && ply<24) {
        const bound = tt-2*depth;
        singular = search((depth-1)>>1,bound-1,bound,ply,check,false,hashMove)<bound;
        if (stopped) return 0;
    }
    const initial=alpha;
    let limit: number;
    if (ply) limit=generate(ply,false);
    else { moves.set(rootMoves,0); limit=rootMoves.length; }
    order(ply,limit,hashMove);
    killers[2*ply+2]=killers[2*ply+3]=0;
    let best=-INF, bestMove=0, played=0, quiets=0;
    for (let i=ply*STRIDE; i<limit; i++) {
        const m=pick(i,limit);
        if (m===exclude) { moves[i]=0; continue; }
        const quiet=!noisy(m), priority=scores[i];
        if (ply && !check && best>-WIN && !pv) {
            if (quiet && priority<100000 && depth<=6 && quiets>=(3+depth*depth)/(improving ? 1 : 2)) break;
            if (depth<=5 && priority<100000 && !see(m,quiet ? -65*depth : -85*depth)) { moves[i]=0; continue; }
        }
        make(m,ply);
        if (attacked(kings[side^8],side)) { undo(m,ply); moves[i]=0; continue; }
        const givesCheck=attacked(kings[side],side^8);
        if (!pv && !check && !givesCheck && quiet && best>-WIN && depth<=3 && estimate+110*depth+70<alpha && priority<100000) {
            undo(m,ply); moves[i]=0; continue;
        }
        path[ply]=m;
        let extension = singular && m===hashMove ? 1 : 0;
        if (givesCheck && ply<22 && (depth<=5 || pv)) extension=1;
        const next=depth-1+extension;
        let score: number;
        if (!played) score=-search(next,-beta,-alpha,ply+1,givesCheck,true);
        else {
            let reduction=0;
            if (depth>=3 && played>=2 && !check && !givesCheck && (quiet || priority<0)) {
                reduction=reductions[depth*STRIDE+played+1] + +(!pv) + +(!improving && ply>1) - 1;
                if (priority>100000) reduction--;
                else if (quiet) reduction-=Math.max(-2,Math.min(2,priority/4800|0));
                if (!ply) reduction--;
                reduction=Math.min(next-1,Math.max(0,reduction));
            }
            score=-search(next-reduction,-alpha-1,-alpha,ply+1,givesCheck,true);
            if (score>alpha && reduction>0 && !stopped) score=-search(next,-alpha-1,-alpha,ply+1,givesCheck,true);
            if (pv && score>alpha && score<beta && !stopped) score=-search(next,-beta,-alpha,ply+1,givesCheck,true);
        }
        undo(m,ply);
        if (stopped) return 0;
        played++;
        if (quiet) quiets++;
        if (score>best) {
            best=score; bestMove=m;
            if (score>alpha) {
                alpha=score;
                if (!ply) iterationMove=m;
                if (score>=beta) { reward(ply,i,depth); break; }
            }
        }
    }
    if (!played) return exclude ? -INF : check ? -MATE+ply : 0;
    if (!exclude) {
        const bound = best>=beta ? LOWER : best>initial ? EXACT : UPPER;
        store(ply,depth,bound,best,bestMove,raw);
        // Learn persistent positional errors, not the gains from tactics.
        if (!check && !noisy(bestMove) && Math.abs(best)<WIN &&
            (bound===EXACT || (bound===LOWER ? best>adjusted : best<adjusted))) {
            const error = (best-adjusted)*depth;
            adjust(correction,corr,Math.max(-900,Math.min(900,error)));
        }
    }
    return best;
}

function legal(): number[] {
    const limit = generate(0,false), result: number[] = [];
    for (let i=0; i<limit; i++) {
        const m=moves[i];
        make(m,0);
        if (!attacked(kings[side^8],side)) result.push(m);
        undo(m,0);
    }
    return result;
}
function san(m: number, all: number[]) {
    const a=m&255, b=dest(m), p=piece(m);
    if (m&CASTLE) return b>a ? 'O-O' : 'O-O-O';
    let text = '';
    if ((p&7)===P) {
        if (victim(m)) text=square(a)[0];
    } else {
        text=names[p&7];
        let rival=false, sameFile=false, sameRank=false;
        for (const other of all) {
            if (other===m || dest(other)!==b || piece(other)!==p) continue;
            rival=true;
            if (file(other&255)===file(a)) sameFile=true;
            if (rank(other&255)===rank(a)) sameRank=true;
        }
        if (rival) text+=!sameFile ? square(a)[0] : !sameRank ? square(a)[1] : square(a);
    }
    return text+(victim(m) ? 'x' : '')+square(b)+(promo(m) ? '='+names[promo(m)] : '');
}

// Repertoire keyed by position, not move number. Earlier lines take priority.
const initial = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const book = new Map<number,number>();
const repertoire = `
e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3
e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5 Qxd8 Kxd8 Nc3
e4 e5 Nf3 Nc6 Bb5 Bc5 c3 Nf6 O-O O-O d4 Bb6 Re1
e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O Re1 a6 Bb3 Ba7
e4 e5 Nf3 Nc6 Bc4 Bc5 d3 Nf6 O-O d6 c3 O-O
e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nc3 Bb4 Nxc6 bxc6 Bd3 O-O
e4 e5 Nf3 Nc6 Nc3 Nf6 Bb5 Bb4 O-O O-O d3 d6
e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4 d5 Bd3 Bd6 O-O O-O c4
e4 e5 Nf3 d6 d4 exd4 Nxd4 Nf6 Nc3 Be7 Bf4
e4 e5 Nc3 Nf6 f4 d5 fxe5 Nxe4 Nf3 Be7
e4 e5 Bc4 Nf6 d3 c6 Nf3 d5 Bb3 Bd6
e4 e5 f4 exf4 Nf3 d5 exd5 Nf6
e4 e5 d4 exd4 Qxd4 Nc6 Qa4 Nf6
e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3
e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be3 Bg7 f3 O-O Qd2 Nc6 Bc4
e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 Nc6 Bg5 e6 Qd2 Be7 O-O-O
e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5 Ndb5 d6 Bg5 a6 Na3 b5 Nd5
e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6 c4 Bg7 Be3 Nf6 Nc3
e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be3 a6 Qd2
e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3 Nc6 Be3
e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3 Bxc3 bxc3 Ne7 Qg4
e4 e6 d4 d5 Nc3 dxe4 Nxe4 Nd7 Nf3 Ngf6 Nxf6 Nxf6 Bd3
e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5 O-O Nc6 Be3
e4 c6 d4 d5 e5 c5 dxc5 e6 Be3
e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3 c6 Bc4
e4 d5 exd5 Nf6 d4 Nxd5 Nf3
e4 d6 d4 Nf6 Nc3 g6 Be3 Bg7 Qd2 O-O O-O-O
e4 g6 d4 Bg7 Nc3 d6 Be3
e4 Nf6 e5 Nd5 d4 d6 Nf3
d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O Nc6
d4 Nf6 c4 e6 Nc3 Bb4 Qc2 O-O a3 Bxc3 Qxc3 d5
d4 Nf6 c4 e6 Nf3 d5 Nc3 Be7 Bg5 O-O e3 h6 Bh4 b6
d4 Nf6 c4 e6 g3 d5 Bg2 Be7 Nf3 O-O O-O dxc4
d4 Nf6 Nf3 d5 c4 e6 Nc3 Be7
d4 Nf6 Nf3 d5 Bf4 c5 e3 Nc6 c3 Qb6
d4 Nf6 Bf4 d5 e3 c5 c3 Nc6 Nd2 Bf5
d4 Nf6 Nc3 d5 Bf4 c5 e3 Nc6
d4 Nf6 e3 d5 Bd3 c5 c3 Nc6
c4 e5 Nc3 Nf6 Nf3 Nc6 g3 Bb4 Bg2 O-O
c4 e5 g3 Nf6 Bg2 d5 cxd5 Nxd5
Nf3 d5 g3 Nf6 Bg2 g6 O-O Bg7 d3 O-O
Nf3 d5 c4 e6 d4 Nf6 Nc3 Be7
Nf3 d5 d4 Nf6 c4 e6
g3 d5 Bg2 e5 d3 Nc6
b3 e5 Bb2 Nc6 e3 Nf6
f4 d5 Nf3 Nf6 e3 g6
`;
function buildBook() {
    for (const line of repertoire.trim().split('\n')) {
        load(initial,'white');
        for (const token of line.split(' ')) {
            const all=legal(), m=all.find(x=>san(x,all)===token);
            if (!m) throw Error(`Invalid book move: ${token} in ${line}`);
            if (!book.has(signature)) book.set(signature,m);
            make(m,0);
        }
    }
}

interface Request {
    fen: string;
    turn: string;
    legal_moves: string[];
    ply: number;
}
const debug = process.argv.includes('--debug');
const targetNodes = Number(process.argv.find(x=>x.startsWith('--nodes='))?.slice(8)) || 34000;
let lastPly=-1;
function think(start: number) {
    nodes=0; stopped=false; age=(age+1)&255;
    // A repeatable node budget, with a wall-clock guard for slow hosts.
    budget = targetNodes;
    deadline = start+520;
    rootMove=rootMoves[0];
    const check=attacked(kings[side],side^8);
    let score=0, completed=0, stable=0;
    killers.fill(0);
    for (let d=1; d<=40; d++) {
        const prior=rootMove, priorScore=score;
        let delta=d>=5 ? 25 : INF, lo=Math.max(-INF,score-delta), hi=Math.min(INF,score+delta);
        iterationMove=0;
        while (true) {
            const result=search(d,lo,hi,0,check,false);
            if (stopped) break;
            if (iterationMove) rootMove=iterationMove;
            if (result<=lo) lo=Math.max(-INF,result-delta);
            else if (result>=hi) hi=Math.min(INF,result+delta);
            else { score=result; completed=d; break; }
            delta*=2;
        }
        if (stopped || Math.abs(score)>WIN) break;
        stable = prior===rootMove ? stable+1 : 0;
        if (d>=5) {
            const volatile = !stable || score<priorScore-42;
            budget = Math.round(targetNodes*(volatile ? 1.4 : stable>=4 ? 0.8 : 1));
        }
        if (nodes>=budget*0.68) break;
    }
    if (debug) console.error({completed,score,nodes,ms:performance.now()-start});
    return rootMove;
}
function choose(req: Request): string {
    const start=performance.now();
    load(req.fen,req.turn);
    if (req.ply<=lastPly || req.ply>lastPly+2) previous.length=0;
    lastPly=req.ply;
    const all=legal(), allowed=new Map<string,string>();
    for (const s of req.legal_moves) allowed.set(s.replace(/[+#]$/,'').replaceAll('0','O'),s);
    const options=new Map<number,string>();
    rootMoves.length=0;
    let mate=0;
    for (const m of all) {
        const offered = allowed.get(san(m,all));
        if (!offered) continue;
        if (offered.endsWith('#')) mate=m;
        options.set(m,offered); rootMoves.push(m);
    }
    if (!rootMoves.length) return req.legal_moves[0];
    const opening=book.get(signature);
    const selected=mate || (rootMoves.length===1 ? rootMoves[0] : opening && options.has(opening) ? opening : think(start));
    if (previous.at(-1)!==signature) previous.push(signature);
    make(selected,0);
    if (!clock) previous.length=0;
    previous.push(signature);
    return options.get(selected)!;
}

// Exercise the search move generator (including make/unmake) independently
// of the runner's legal list. Known leaf counts include EP and promotions.
function perft(depth: number, ply=0): number {
    if (!depth) return 1;
    let leaves=0;
    const limit=generate(ply,false);
    for (let i=ply*STRIDE; i<limit; i++) {
        const m=moves[i];
        make(m,ply);
        if (!attacked(kings[side^8],side)) leaves+=perft(depth-1,ply+1);
        undo(m,ply);
    }
    return leaves;
}
function selfTest() {
    const counts: [string,number][] = [
        [initial,197281],
        ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1',4085603],
        ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1',43238],
        ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1',422333],
        ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8',2103487],
        ['r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10',3894594],
    ];
    for (const [fen,expected] of counts) {
        load(fen,'white');
        const actual=perft(4);
        if (actual!==expected) throw Error(`perft: ${fen}: ${actual} != ${expected}`);
        console.log(`perft(4): ${actual} OK`);
    }
    // No check or mate suffixes: the search must find the combinations.
    for (const [fen,expected] of [
        ['5r1k/6pp/7N/8/2Q5/8/8/6K1 w - - 0 1','Qg8'],
        ['4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 1','Qb8'],
        ['r1b1k1nr/p2p1ppp/n2B4/1p1NPN1P/6P1/3P1Q2/P1P1K3/q5b1 w kq - 0 21','Nxg7'],
        ['8/k1P5/2K5/8/8/8/8/8 w - - 0 1','c8=R'],
        ['6k1/8/8/8/8/3Q4/4p1K1/8 b - - 0 1','e1=N'],
    ]) {
        const turn=fen.split(' ')[1]==='w' ? 'white' : 'black';
        load(fen,turn);
        const all=legal();
        const result=choose({fen,turn,legal_moves:all.map(m=>san(m,all)),ply:0});
        if (result!==expected) throw Error(`tactic: ${fen}: ${result} != ${expected}`);
        console.log(`tactic: ${result} OK`);
    }
}

buildBook();
if (process.argv.includes('--selftest')) selfTest();
else {
    const input=createInterface({input:process.stdin,crlfDelay:Infinity});
    input.on('line', line=>{
        const request=JSON.parse(line);
        if (request.type==='choose') {
            const san=choose(request);
            console.log(JSON.stringify({type:'move',san}));
        }
    });
}
