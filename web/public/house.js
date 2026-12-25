// Floor plan of the house, in metres: an invented one, to be replaced with your own. x grows to the right, y downwards.
export const HOUSE = { width: 17.9, height: 14.4 };

const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

// Every space can hold sensors, balconies included. "balcony" only changes how it is drawn; its id must begin with "balcone-".
export const ROOMS = [
  { id: "cucina", label: "Cucina", pts: box(0.6, 0.6, 5.4, 5) },
  { id: "bagno", label: "Bagno", pts: box(5.4, 0.6, 8, 5) },
  { id: "camera-1", label: "Camera 1", pts: box(8, 0.6, 12.8, 5) },
  { id: "camera-2", label: "Camera 2", pts: box(12.8, 0.6, 17.3, 5) },
  { id: "soggiorno", label: "Soggiorno", pts: box(0.6, 5, 8, 12.2) },
  { id: "ingresso", label: "Ingresso", pts: box(8, 5, 17.3, 7.8) },
  { id: "studio", label: "Studio", pts: box(8, 7.8, 12.8, 12.2) },
  { id: "lavanderia", label: "Lavanderia", pts: box(12.8, 7.8, 17.3, 12.2) },
  { id: "balcone-soggiorno", label: "Balcone", balcony: true, pts: box(0.6, 12.2, 8, 14.3) },
];

export function roomBox(room) {
  const xs = room.pts.map((p) => p[0]);
  const ys = room.pts.map((p) => p[1]);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

// Where the room's name is written: near its top edge, so the middle stays free for sensors.
export function labelPoint(room) {
  if (room.labelAt) return room.labelAt;
  const b = roomBox(room);
  return [(b.x0 + b.x1) / 2, b.y0 + 0.55];
}

export function roomAt(x, y) {
  for (const r of ROOMS) {
    let inside = false;
    for (let i = 0, j = r.pts.length - 1; i < r.pts.length; j = i++) {
      const [xi, yi] = r.pts[i];
      const [xj, yj] = r.pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    if (inside) return r;
  }
  return null;
}

// The middle of a room: the centre of its area. For an L-shaped space that point can fall
// outside the walls, and then the middle of its largest arm is used instead.
export function roomCenter(room) {
  // Rooms of an odd shape say themselves where there is space to write.
  if (room.middle) return room.middle;
  let area = 0, cx = 0, cy = 0;
  for (let i = 0, j = room.pts.length - 1; i < room.pts.length; j = i++) {
    const [x0, y0] = room.pts[j], [x1, y1] = room.pts[i];
    const cross = x0 * y1 - x1 * y0;
    area += cross; cx += (x0 + x1) * cross; cy += (y0 + y1) * cross;
  }
  const c = [cx / (3 * area), cy / (3 * area)];
  // Comfortably inside: the point and four points around it all fall in this room.
  const inside = ([x, y]) => [[0, 0], [0.5, 0], [-0.5, 0], [0, 0.35], [0, -0.35]].every(([dx, dy]) => roomAt(x + dx, y + dy) === room);
  if (inside(c)) return c;
  // Otherwise the best of a grid of points: the one farthest from the walls.
  const b = roomBox(room);
  let best = c, bestRoom = -1;
  for (let x = b.x0 + 0.25; x < b.x1; x += 0.25) for (let y = b.y0 + 0.25; y < b.y1; y += 0.25) {
    if (roomAt(x, y) !== room) continue;
    let free = 0;
    while (free < 6 && [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dy]) => roomAt(x + dx * (free + 0.25), y + dy * (free + 0.25)) === room)) free += 0.25;
    // Width counts more than height: what is written there is wider than tall.
    const wide = [1, -1].every((d) => roomAt(x + d * (free + 0.75), y) === room) ? 0.1 : 0;
    if (free + wide > bestRoom) { bestRoom = free + wide; best = [x, y]; }
  }
  return best;
}

export const roomById = (id) => ROOMS.find((r) => r.id === id) || null;
