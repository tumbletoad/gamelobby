import type { Catalog, Game, InputMethod, Platform } from '../../sdk/index'

// Invented titles for the library. They exist only in tests: nothing here can be played, and no build includes them.

/** A small picture without letters, drawn from a few shapes. The seed keeps it the same in every run. */
function picture(kind: string, seed: number, [sky, far, near, glow]: readonly string[]): string {
  let state = seed * 2654435761 % 4294967296 || 1
  const random = (from: number, to: number) => { state = (state * 1664525 + 1013904223) % 4294967296; return Math.round(from + state / 4294967296 * (to - from)) }
  const many = (count: number, draw: (index: number) => string) => Array.from({ length: count }, (_, index) => draw(index)).join('')
  const ridge = (top: number, rough: number, fill: string) => `<path fill="${fill}" d="M0 360V${top}${many(9, n => `L${(n + 1) * 80 - 40} ${top + random(-rough, rough)}`)}L640 ${top}V360z"/>`
  const shapes: Record<string, () => string> = {
    hills: () => `<circle cx="${random(120, 520)}" cy="${random(70, 140)}" r="${random(28, 62)}" fill="${glow}"/>` + ridge(190, 60, far!) + ridge(270, 34, near!),
    road: () => `<circle cx="320" cy="150" r="${random(50, 90)}" fill="${glow}"/>` + ridge(170, 26, far!) + `<path fill="${near}" d="M0 360V200h640v160z"/><path fill="${sky}" opacity=".5" d="M${random(290, 340)} 178h14l${random(120, 260)} 182H${random(60, 200)}z"/><path fill="${glow}" d="M318 190h5l8 40h-18zM312 250h17l14 60h-42z"/>`,
    city: () => many(13, n => `<path fill="${n % 2 ? far : near}" d="M${n * 52 - 20} 360V${random(90, 250)}h${random(36, 58)}v270z"/>`) + many(26, () => `<path fill="${glow}" d="M${random(0, 62) * 10 + 4} ${random(20, 34) * 10}h6v9h-6z"/>`),
    board: () => many(40, n => `<path fill="${(n + Math.floor(n / 8)) % 2 ? far : near}" d="M${n % 8 * 80} ${Math.floor(n / 8) * 72}h80v72h-80z"/>`) + many(7, n => `<circle cx="${random(0, 7) * 80 + 40}" cy="${random(0, 4) * 72 + 36}" r="25" fill="${n % 2 ? glow : sky}"/>`),
    space: () => many(46, () => `<circle cx="${random(0, 640)}" cy="${random(0, 360)}" r="${random(1, 3)}" fill="${glow}"/>`) + `<circle cx="${random(140, 500)}" cy="${random(150, 250)}" r="${random(70, 130)}" fill="${far}"/><ellipse cx="320" cy="200" rx="${random(200, 290)}" ry="${random(14, 34)}" fill="none" stroke="${glow}" stroke-width="7" transform="rotate(${random(-24, 24)} 320 200)"/>`,
    sea: () => `<circle cx="${random(100, 540)}" cy="120" r="44" fill="${glow}"/>` + many(5, n => `<path fill="${n % 2 ? near : far}" opacity="${0.7 + n * 0.07}" d="M0 360V${180 + n * 34}${many(8, m => `q40 ${m % 2 ? 26 : -26} 80 0`)}V360z"/>`),
    maze: () => many(9, n => `<rect x="${20 + n * 36}" y="${12 + n * 20}" width="${600 - n * 72}" height="${336 - n * 40}" rx="6" fill="${n % 2 ? near : far}"/>`) + `<circle cx="320" cy="180" r="12" fill="${glow}"/><path fill="${glow}" d="M${random(30, 560)} ${random(20, 320)}h24v24h-24z"/>`,
    rings: () => many(6, n => `<circle cx="${random(280, 360)}" cy="${random(160, 200)}" r="${170 - n * 27}" fill="${n % 2 ? far : near}"/>`) + `<circle cx="320" cy="180" r="16" fill="${glow}"/>` + many(3, () => `<path stroke="${glow}" stroke-width="6" d="M${random(60, 580)} ${random(30, 330)}l60-20"/>`),
    blocks: () => many(22, n => `<path fill="${[far, near, glow][n % 3]}" d="M${random(0, 15) * 40} ${360 - random(1, 7) * 40}h40v40h-40z"/>`) + `<path fill="${near}" d="M0 330h640v30H0z"/>`,
    forest: () => `<circle cx="${random(120, 520)}" cy="90" r="40" fill="${glow}"/>` + many(17, n => `<path fill="${n % 2 ? near : far}" d="M${n * 40 - 20} 360l${random(26, 44)}-${random(150, 270)} ${random(26, 44)} 270z"/>`)
  }
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" preserveAspectRatio="xMidYMid slice"><rect width="640" height="360" fill="${sky}"/>${shapes[kind]!()}</svg>`)
}

const colors = [
  ['#16324f', '#2a628f', '#0b1d30', '#ffd166'], ['#f4d6a0', '#d9825b', '#5a2a27', '#fff3d6'], ['#0f1020', '#3d2c8d', '#1a1443', '#ff6ad5'], ['#cfe8d5', '#5fa777', '#1f4d36', '#fff7c2'],
  ['#2b0f1e', '#8a1c3b', '#4a1026', '#ffb347'], ['#dfe9f3', '#7fa3c7', '#2d4a6b', '#ff8552'], ['#12211d', '#21715d', '#0e3b31', '#b8f26b'], ['#f7e7ef', '#c97b9f', '#5d2e46', '#ffe08a'],
  ['#241a12', '#8a5a2b', '#4b2e16', '#ffcf7d'], ['#101820', '#36505f', '#1b2b35', '#5de0e6'], ['#e9e4d4', '#9a9468', '#4a4a32', '#d1495b'], ['#1d1029', '#6a3c8f', '#321b47', '#7ef0c0']
] as const

const everywhere: Platform[] = ['windows', 'macos', 'linux', 'android', 'ios'], desk: Platform[] = ['windows', 'macos', 'linux']
const mouse: InputMethod[] = ['keyboard-mouse'], pad: InputMethod[] = ['keyboard', 'gamepad'], both: InputMethod[] = ['keyboard-mouse', 'gamepad'], hand: InputMethod[] = ['pointer', 'touch']
const makers = ['Lantern Row', 'Ninefold', 'Salt & Signal', 'Brackwater', 'Studio Onbekend', 'Two Left Boots', 'Halfway House', 'Copper Finch']
type Way = 'ffa' | 'teams' | 'coop' | 'duel'
type Line = [name: string, genre: string, kind: string, players: [number, number], ways: Way, core: number, minutes: [number, number], inputs: InputMethod[], tags: string[], description: string, maps: string[]]

const lines: Line[] = [
  ['Ferrous', 'First-person shooter', 'city', [2, 12], 'teams', 64, [8, 12], mouse, ['Tactical', 'Competitive'], 'Two crews, one foundry and a magnet that pulls every dropped weapon to the middle.', ['Crucible', 'Slag Yard', 'Cold Shift']],
  ['Glasshouse Nine', 'First-person shooter', 'forest', [1, 8], 'ffa', 52, [6, 10], mouse, ['Fast', 'Bots'], 'Every wall breaks. By the last minute the whole greenhouse is one open floor.', ['Palm Court', 'Fern Wing', 'Boiler Room', 'Orchid Stair']],
  ['Nightpost', 'First-person shooter', 'hills', [2, 10], 'teams', 71, [15, 25], mouse, ['Tactical', 'Stealth'], 'Carry one letter across the border. Only the courier knows who has it.', ['Pass Eleven', 'Signal House']],
  ['Ricochet Union', 'First-person shooter', 'rings', [2, 6], 'duel', 28, [3, 6], both, ['Fast', 'Competitive'], 'You cannot aim at anyone directly. Every shot has to bounce once.', ['Cue', 'Cushion', 'Long Table']],
  ['Low Tide Rangers', 'Third-person shooter', 'sea', [1, 4], 'coop', 83, [20, 35], both, ['Story', 'Co-op'], 'Hold a lighthouse through one night while the sea leaves and comes back.', ['Spit Light', 'The Flats', 'Breakwater']],
  ['Paper Armada', 'Third-person shooter', 'sea', [2, 16], 'teams', 46, [10, 15], both, ['Ships', 'Casual'], 'Folded ships, ink cannons and a bath that somebody keeps draining.', ['Bathwater', 'Gutter Run', 'Ink Well']],
  ['Kiln', 'Top-down shooter', 'maze', [1, 4], 'coop', 19, [10, 15], pad, ['Co-op', 'Retro'], 'Shoot clay, not bullets. What you build in the heat stays as cover.', ['First Firing', 'Glaze', 'Crackle', 'Raku', 'Ash Pit']],
  ['Swarm Theory', 'Top-down shooter', 'space', [1, 8], 'coop', 23, [12, 20], both, ['Co-op', 'Bots'], 'The swarm learns from whoever shoots most. Take turns being brave.', ['Petri', 'Culture', 'Outbreak']],
  ['Apex & Apricots', 'Racing', 'road', [1, 8], 'ffa', 38, [4, 7], pad, ['Arcade', 'Casual'], 'Delivery vans on orchard roads. Fewer bruises on the fruit, more points.', ['Orchard Loop', 'Market Day', 'Cider Hill', 'Frost Road']],
  ['Tarmac Ballet', 'Racing', 'road', [1, 12], 'ffa', 67, [5, 9], pad, ['Drift', 'Competitive'], 'Points for the line you draw, not only for the finish.', ['Pier', 'Old Airport', 'Spiral Garage', 'Harbour Night']],
  ['Ice Lane', 'Racing', 'hills', [1, 6], 'ffa', 31, [3, 5], pad, ['Simulation', 'Short rounds'], 'Four blades, no brakes and a canal that freezes while you race on it.', ['Canal Nine', 'Windmill Bend']],
  ['Thermal', 'Racing', 'hills', [1, 10], 'ffa', 44, [6, 10], both, ['Flying', 'Relaxed'], 'Gliders without engines. Read the clouds and arrive with height to spare.', ['Cliff Line', 'Salt Plain', 'Storm Edge']],
  ['Kerbside Kings', 'Racing', 'city', [2, 8], 'teams', 57, [8, 12], pad, ['Arcade', 'Chaotic'], 'Two teams move house at the same time through the same narrow street.', ['Steep Street', 'One Way', 'Bridge Out']],
  ['Slipstream 404', 'Racing', 'space', [1, 16], 'ffa', 49, [3, 6], pad, ['Futuristic', 'Fast'], 'Anti-gravity sleds on a track that deletes itself behind the last racer.', ['Null', 'Overflow', 'Recursion', 'Checksum', 'Root']],
  ['Commonground', 'Strategy', 'board', [2, 6], 'ffa', 26, [25, 45], hand, ['Economy', 'Negotiation'], 'Everyone shares one field. Take too much and nobody eats next year.', ['Village Green', 'River Meadow']],
  ['Ridge by Ridge', 'Strategy', 'hills', [2, 8], 'teams', 74, [30, 50], mouse, ['War', 'Real-time'], 'Supplies decide how far you get, and nobody sees the whole map.', ['Causeway', 'Three Valleys', 'Winter Line', 'Fen']],
  ['Dominion of Moss', 'Strategy', 'forest', [1, 4], 'ffa', 18, [15, 30], hand, ['Turn-based', 'Relaxed'], 'Grow slowly over a fallen statue and crowd your neighbours out of the sun.', ['Colossus', 'Fountain', 'Broken Arch']],
  ['Signal Corps', 'Strategy', 'city', [2, 10], 'teams', 41, [12, 20], mouse, ['Real-time', 'Teamwork'], 'One player sees the city, the others only hear what you tell them.', ['Exchange', 'Rooftops']],
  ['Little Empires of Lint', 'Strategy', 'blocks', [1, 6], 'ffa', 15, [20, 30], hand, ['Turn-based', 'Casual'], 'A pocket, a button and six tribes that all want the button.', ['Left Pocket', 'Laundry Day', 'Sofa Gap']],
  ['Harrow', 'Tower defense', 'hills', [1, 4], 'coop', 33, [20, 30], mouse, ['Co-op', 'Fantasy'], 'Plough the path the enemy walks. Tomorrow they walk it again, and so do you.', ['Long Acre', 'Hedge', 'Stone Barn']],
  ['Overcast', 'Tower defense', 'city', [1, 6], 'coop', 29, [15, 25], hand, ['Co-op', 'Weather'], 'Place the clouds. The lightning chooses for itself.', ['Weather Station', 'Delta', 'High Pressure']],
  ['Second Breakfast', 'Cooking', 'blocks', [2, 4], 'coop', 22, [5, 8], pad, ['Co-op', 'Chaotic'], 'Four cooks, one pan and an inn full of people who have eaten already.', ['Inn', 'Ferry Galley', 'Mountain Hut', 'Station Buffet']],
  ['Umami Court', 'Cooking', 'city', [2, 8], 'teams', 27, [8, 12], pad, ['Casual', 'Competitive'], 'Two food stalls face to face. Steal a recipe by tasting it first.', ['Night Market', 'Fairground']],
  ['Werewolves of Platform 3', 'Social deduction', 'city', [5, 16], 'ffa', 12, [10, 20], hand, ['Talking', 'Party'], 'The last train is late and two travellers only pretend to be waiting.', ['Waiting Room', 'Sleeper Car']],
  ['The Forger', 'Social deduction', 'maze', [4, 10], 'ffa', 9, [8, 15], hand, ['Drawing', 'Party'], 'Everybody draws the same painting. One of you has never seen it.', ['Gallery', 'Auction House']],
  ['Quiet Mutiny', 'Social deduction', 'sea', [6, 12], 'teams', 21, [15, 25], mouse, ['Talking', 'Ships'], 'Keep the ship on course by day. Decide at night who should command it.', ['Brig', 'Ironclad']],
  ['Blink Blink', 'Party game', 'rings', [2, 16], 'ffa', 7, [2, 4], hand, ['Short rounds', 'Reflex'], 'Forty games of four seconds. You lose by blinking at the wrong moment.', ['Mix', 'Long Mix']],
  ['Hat Trick', 'Party game', 'blocks', [2, 8], 'ffa', 24, [5, 10], pad, ['Chaotic', 'Casual'], 'Whoever wears the hat scores. Whoever scores becomes very visible.', ['Attic', 'Ice Rink', 'Carousel']],
  ['Loud Library', 'Party game', 'blocks', [3, 12], 'ffa', 14, [6, 10], hand, ['Talking', 'Party'], 'Read a sentence aloud without giving away which book it came from.', ['Reading Room']],
  ['Sock Puppet Court', 'Party game', 'city', [3, 9], 'teams', 16, [10, 15], hand, ['Talking', 'Party'], 'Defend the silliest case of the day before a jury of your friends.', ['Small Claims', 'High Court']],
  ['Brushfire', 'Drawing', 'forest', [2, 12], 'ffa', 8, [6, 12], hand, ['Party', 'Casual'], 'A drawing passes from hand to hand and burns a little at every stop.', ['Sketch', 'Mural']],
  ['Wordwright', 'Word game', 'board', [1, 8], 'ffa', 6, [8, 15], hand, ['Words', 'Turn-based'], 'Carve long words out of one block. What you cut off goes to your neighbour.', ['Oak', 'Marble']],
  ['Margin of Error', 'Quiz', 'rings', [1, 32], 'ffa', 5, [10, 15], hand, ['Party', 'Short rounds'], 'Nobody knows the answer. The best wrong number wins.', ['Everything', 'Distances', 'Dates']],
  ['Pub Cartographer', 'Quiz', 'hills', [2, 20], 'teams', 11, [12, 20], hand, ['Party', 'Maps'], 'Draw the border from memory. Your table is judged together.', ['Europe', 'The World', 'Rivers']],
  ['Knuckle & Thread', 'Fighting', 'city', [2, 4], 'duel', 48, [3, 6], pad, ['Competitive', 'Short rounds'], 'Two tailors settle an argument. Every hit undoes a seam.', ['Workshop', 'Silk Road', 'Back Alley']],
  ['Crane Style', 'Fighting', 'sea', [2, 2], 'duel', 39, [2, 4], pad, ['Competitive', 'Precision'], 'One hit each. The wait before it is the whole game.', ['Reed Lake', 'Snow Gate']],
  ['Pillow Fort', 'Fighting', 'blocks', [2, 8], 'ffa', 20, [4, 8], pad, ['Casual', 'Chaotic'], 'Soft weapons, tall furniture and parents on the stairs.', ['Bunk Bed', 'Living Room', 'Camping']],
  ['Goalkeepers Only', 'Sports', 'hills', [2, 8], 'teams', 25, [5, 8], pad, ['Football', 'Casual'], 'Eight keepers and not one striker. Somebody has to leave the goal.', ['Village Pitch', 'Rooftop', 'Beach']],
  ['Curling Club', 'Sports', 'rings', [2, 8], 'teams', 17, [15, 25], hand, ['Turn-based', 'Relaxed'], 'Sweep hard, shout harder and blame the ice.', ['Club Night', 'Frozen Pond']],
  ['Long Jumpers', 'Sports', 'hills', [1, 12], 'ffa', 13, [3, 5], pad, ['Short rounds', 'Casual'], 'Eleven events that all turn out to be long jump.', ['Stadium', 'School Field']],
  ['Velodrome', 'Sports', 'rings', [1, 10], 'teams', 30, [4, 8], both, ['Cycling', 'Competitive'], 'Ride in the wind for your team, or hide behind it until the last lap.', ['Wooden Bowl', 'Concrete Bowl']],
  ['Padel After Work', 'Sports', 'city', [2, 4], 'teams', 23, [8, 15], pad, ['Casual', 'Short rounds'], 'The glass is in play. So is your colleague.', ['Cage', 'Terrace']],
  ['Cairn', 'Puzzle', 'hills', [1, 4], 'coop', 14, [15, 25], hand, ['Relaxed', 'Co-op'], 'Stack stones together and take away one that nobody will miss.', ['Coast', 'Pass', 'Summit']],
  ['Two Keys', 'Puzzle', 'maze', [2, 2], 'coop', 32, [20, 40], both, ['Co-op', 'Talking'], 'Each of you sees half of the room. Describe it well.', ['Study', 'Observatory', 'Vault', 'Archive']],
  ['Gearbox Garden', 'Puzzle', 'rings', [1, 6], 'coop', 19, [10, 20], hand, ['Co-op', 'Relaxed'], 'Water the plants with a machine that you are still building.', ['Greenhouse', 'Roof', 'Conservatory']],
  ['Tangram Thieves', 'Puzzle', 'blocks', [1, 4], 'coop', 11, [8, 12], hand, ['Co-op', 'Stealth'], 'Fold yourselves into the shape the guard expects to see.', ['Museum', 'Embassy']],
  ['Deepwater Salvage', 'Survival', 'sea', [1, 6], 'coop', 78, [30, 60], both, ['Co-op', 'Exploration'], 'One air hose for the whole crew. Decide together who goes further in.', ['Wreck of the Aster', 'Trench', 'Kelp Wall']],
  ['Ember Winter', 'Survival', 'forest', [1, 8], 'coop', 86, [40, 90], mouse, ['Co-op', 'Crafting'], 'Keep one fire alive until spring. Everything you own can burn.', ['Hollow', 'Lake Camp']],
  ['Last Bus Home', 'Survival', 'city', [1, 4], 'coop', 59, [20, 30], both, ['Co-op', 'Horror'], 'The bus stops for anyone who waits. Check the seat behind you.', ['Night Line', 'Ring Road', 'Terminus']],
  ['Tenfold Dungeon', 'Role-playing', 'maze', [1, 4], 'coop', 62, [25, 45], both, ['Co-op', 'Fantasy'], 'The same ten rooms in another order every time, and they remember you.', ['Cellar', 'Crypt', 'Clockwork Floor', 'Throne']],
  ['Saltmarrow', 'Role-playing', 'sea', [1, 6], 'coop', 92, [45, 90], both, ['Story', 'Turn-based'], 'A coast that trades in secrets. Share yours carefully.', ['Harbour', 'Marsh Road', 'The Lamp']],
  ['Guild of Idle Heroes', 'Role-playing', 'forest', [1, 5], 'coop', 37, [15, 30], hand, ['Fantasy', 'Casual'], 'You manage the heroes. The heroes manage to get lost.', ['Old Forest', 'Bridge Town']],
  ['Foundry Street', 'Building', 'city', [1, 8], 'coop', 55, [30, 90], mouse, ['Economy', 'Relaxed'], 'One street, eight workshops and a tram that has to run on time.', ['Canal Side', 'Uptown', 'Harbour Front']],
  ['Cloudloft', 'Building', 'sea', [1, 10], 'coop', 47, [20, 60], both, ['Relaxed', 'Crafting'], 'Hang a village from balloons. Mind the weight of the bakery.', ['Calm Sky', 'Trade Wind']],
  ['Marble Works', 'Building', 'rings', [1, 4], 'coop', 28, [15, 30], hand, ['Physics', 'Relaxed'], 'Build one marble run together, each from your own side of the wall.', ['Workbench', 'Staircase', 'Whole House']],
  ['Orbital Ltd', 'Simulation', 'space', [1, 6], 'coop', 69, [30, 60], mouse, ['Physics', 'Economy'], 'Launch what the customer asked for. Bring some of it back.', ['Low Orbit', 'Lunar Contract', 'Debris Field']],
  ['Shunting Yard', 'Simulation', 'road', [1, 8], 'coop', 42, [20, 40], mouse, ['Trains', 'Teamwork'], 'Sort forty wagons before the night mail needs the line.', ['Junction', 'Port Sidings']],
  ['Tower Control', 'Simulation', 'space', [1, 5], 'coop', 34, [15, 30], both, ['Talking', 'Teamwork'], 'Five desks, one sky. Hand your planes over before you lose them.', ['Regional', 'Island', 'Hub']],
  ['Hold Your Horses', 'Card game', 'board', [2, 6], 'ffa', 6, [10, 20], hand, ['Cards', 'Bluffing'], 'Play the slow horse early. Everyone believes a slow horse.', ['Short Track', 'Steeplechase']],
  ['Ninety-Nine Crowns', 'Card game', 'rings', [2, 8], 'ffa', 5, [8, 15], hand, ['Cards', 'Party'], 'Add to the pile without passing ninety-nine. The crown goes to the boldest.', ['Parlour']],
  ['Deckhand', 'Card game', 'sea', [1, 4], 'coop', 13, [20, 30], hand, ['Cards', 'Co-op'], 'The crew shares one hand of cards and one leaking ship.', ['Coastal', 'Open Sea', 'Ice']],
  ['Tilework', 'Board game', 'board', [2, 4], 'ffa', 10, [20, 35], hand, ['Turn-based', 'Relaxed'], 'Lay a floor together and sign only the part you are proud of.', ['Bathhouse', 'Courtyard']],
  ['Polder', 'Board game', 'blocks', [2, 5], 'ffa', 12, [25, 40], hand, ['Economy', 'Turn-based'], 'Pump, plant and agree who pays for the dike.', ['North', 'Lake', 'Island']],
  ['Checkmates', 'Board game', 'board', [4, 4], 'teams', 7, [10, 25], hand, ['Chess', 'Teamwork'], 'Chess in pairs. You may not talk about the next move.', ['Club', 'Blitz']],
  ['Bounce House', 'Platformer', 'blocks', [1, 8], 'ffa', 26, [4, 8], pad, ['Casual', 'Short rounds'], 'The floor jumps, you steer.', ['Castle', 'Bakery', 'Aquarium', 'Thunder']],
  ['Shadow Relay', 'Platformer', 'forest', [2, 6], 'teams', 35, [6, 10], pad, ['Teamwork', 'Precision'], 'Run in your partner’s shadow. Outside it you slow to a walk.', ['Dusk', 'Aqueduct', 'Cranes']],
  ['Gravity Is Optional', 'Platformer', 'space', [1, 4], 'coop', 30, [10, 18], pad, ['Co-op', 'Physics'], 'Each of you falls in another direction.', ['Lab', 'Shaft', 'Outside']],
  ['Metronome', 'Rhythm', 'rings', [1, 8], 'ffa', 40, [3, 5], both, ['Music', 'Short rounds'], 'The beat belongs to whoever kept it best last time.', ['Kitchen Set', 'Brass Night', 'Rain']],
  ['Street Choir', 'Rhythm', 'city', [2, 12], 'teams', 36, [4, 8], hand, ['Music', 'Casual'], 'Two choirs on two corners. Win over the people who walk past.', ['Square', 'Underpass']],
  ['Hide & Sheep', 'Hide and seek', 'hills', [3, 16], 'teams', 18, [5, 8], both, ['Casual', 'Stealth'], 'A field with sixty sheep. Nine of them walk a little too neatly.', ['Meadow', 'Shearing Day', 'Snow Field']],
  ['Prop Department', 'Hide and seek', 'maze', [4, 12], 'teams', 45, [6, 10], mouse, ['Stealth', 'Chaotic'], 'Hide as furniture on a film set while the scene keeps changing.', ['Western', 'Kitchen Drama', 'Space Opera']],
  ['Echo Chamber', 'Experimental', 'rings', [1, 3], 'coop', 4, [5, 12], hand, ['Music', 'Relaxed'], 'Say something. The room answers a little differently each time.', ['Room']]
]

const sides = [{ id: 'amber', name: 'Amber', color: '#c98a12' }, { id: 'teal', name: 'Teal', color: '#13857b' }]
/** Seventy-two titles that differ in everything the library can show or ask about. */
export const invented: Game[] = lines.map(([name, genre, kind, [minPlayers, maxPlayers], way, core, minutes, inputs, tags, description, maps], n) => {
  const palette = (shift: number) => colors[(n * 5 + shift) % colors.length]!
  const bots = tags.includes('Bots')
  return {
    protocolVersion: 2, id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), name, version: `${1 + n % 3}.${n % 7}.0`, genre, description, image: picture(kind, n + 11, palette(0)),
    developer: makers[n * 3 % makers.length], released: new Date(Date.UTC(2026, 11, 28) - n * 37 % 100 * 86_400_000 * 6).toISOString().slice(0, 10),
    // One that says little, as an early game would.
    ...genre === 'Experimental' ? {} : { tags, inputs, minutes, platforms: inputs === hand ? everywhere : n % 6 === 2 ? desk.slice(0, 1) : n % 6 === 4 ? desk.slice(0, 2) : desk },
    coreBytes: core * 1_000_000, playerSettings: [], localSettings: [],
    settings: bots ? [{ id: 'bots', label: 'Fill with bots up to', kind: 'number', default: 4, min: 0, max: maxPlayers, step: 1 }] : [],
    maps: maps.map((title, m) => ({
      id: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name: title, description, image: picture(kind, n * 31 + m + 3, palette(m * 2 + 1)), bytes: Math.round((2 + core * (0.25 + (n + m * 3) % 5 * 0.11)) * 10) * 100_000,
      // A large map for few, a small one for many.
      minPlayers, maxPlayers: Math.max(minPlayers, maxPlayers - (m % 2 ? Math.floor(maxPlayers / 4) : 0)),
      ...way === 'teams' ? { format: 'Two teams', teams: sides } : way === 'coop' ? { format: 'Everyone together', teams: sides.slice(0, 1) } : { format: way === 'duel' ? 'Duel' : 'Free for all', teams: [], ...bots && { fill: 'bots' } },
      settings: []
    }))
  }
})

export const library = (games: Game[]): Catalog => ({ protocolVersion: 2, revision: '4f2c9a71d0', games: [...games, ...invented] })
