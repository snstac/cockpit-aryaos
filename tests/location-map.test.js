// Offline tests for the location card's projection and SVG base map in aryaos.js.
// Only the code from LOC_NS up to locBestTpv runs, in a fresh Node VM with a fake
// SVG DOM. The bounding box and the triangle are invented; the shipped geography,
// GPS, timers and the network are never used.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SOURCE_PATH = process.env.ARYAOS_JS || path.join(__dirname, "..", "aryaos.js");
const SOURCE = fs.readFileSync(SOURCE_PATH, "utf8");
const START = 'const LOC_NS = "http://www.w3.org/2000/svg";';
const END = "function locBestTpv(";
const SVG_NS = "http://www.w3.org/2000/svg";

// West, south, east, north: not symmetric, so a swapped edge cannot go unnoticed.
const BBOX = [10, 20, 50, 60];
const TRIANGLE = [[10, 60], [50, 20], [20, 45]];

function mapSource() {
    for (const marker of [START, END])
        assert.equal(SOURCE.split(marker).length, 2, "one extraction marker: " + marker);
    const start = SOURCE.indexOf(START);
    const end = SOURCE.indexOf(END);
    assert.ok(start < end, "extraction markers are in order");
    return SOURCE.slice(start, end);
}

class FakeElement {
    constructor(namespace, tag) {
        Object.assign(this, { namespace, tag, attributes: {}, children: [], style: {} });
    }
    get firstChild() { return this.children[0] || null; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    appendChild(child) { this.children.push(child); return child; }
    insertBefore(child, before) {
        const at = before === null ? this.children.length : this.children.indexOf(before);
        assert.notEqual(at, -1, "the reference node is a child");
        this.children.splice(at, 0, child);
        return child;
    }
    findAll(tag) {
        return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.findAll(tag)]);
    }
}

function loadMap({ box = null, rings = [TRIANGLE] } = {}) {
    const state = { box, created: 0 };
    const context = vm.createContext({
        window: { ARYAOS_BASEMAP: { bbox: BBOX, rings } },
        document: {
            createElementNS(namespace, tag) {
                state.created += 1;
                return new FakeElement(namespace, tag);
            },
        },
        $(id) {
            assert.equal(id, "loc-map");
            return state.box;
        },
    });
    vm.runInContext(mapSource(), context, { filename: SOURCE_PATH });
    return { context, state };
}

// Web Mercator, written differently from the source: asinh(tan(latitude)).
function expectedXY([lon, lat]) {
    const mercator = (degrees) => Math.asinh(Math.tan(degrees * Math.PI / 180));
    const [west, south, east, north] = BBOX;
    return [
        1000 * (lon - west) / (east - west),
        640 * (mercator(north) - mercator(lat)) / (mercator(north) - mercator(south)),
    ];
}

function assertClose(actual, expected, message) {
    assert.equal(actual.length, 2, message);
    [0, 1].forEach((i) => assert.ok(Math.abs(actual[i] - expected[i]) < 1e-6, `${message}: ${actual} is not ${expected}`));
}

test("the corners of the bounding box project to the corners of the view", () => {
    const { context } = loadMap();
    assertClose(context.locProject(10, 60), [0, 0], "northwest");
    assertClose(context.locProject(50, 60), [1000, 0], "northeast");
    assertClose(context.locProject(10, 20), [0, 640], "southwest");
    assertClose(context.locProject(50, 20), [1000, 640], "southeast");
});

test("interior points follow Web Mercator", () => {
    const { context } = loadMap();
    for (const point of [[20, 45], [30, 40], [49.5, 20.5]])
        assertClose(context.locProject(...point), expectedXY(point), "point " + point);
});

test("a larger longitude moves only east and a larger latitude moves only up", () => {
    const { context } = loadMap();
    const [x, y] = context.locProject(30, 40);
    const [eastX, eastY] = context.locProject(31, 40);
    const [northX, northY] = context.locProject(30, 41);
    assert.ok(eastX > x, "east increases x");
    assert.equal(eastY, y);
    assert.ok(northY < y, "north decreases y");
    assert.equal(northX, x);
});

test("view membership includes the boundary and excludes points just outside", () => {
    const { context } = loadMap();
    for (const [lon, lat] of [[30, 40], [10, 40], [50, 40], [30, 20], [30, 60], [10, 20], [50, 60]])
        assert.equal(context.locInView(lon, lat), true, `${lon},${lat} is in view`);
    for (const [lon, lat] of [[9.999, 40], [50.001, 40], [30, 19.999], [30, 60.001]])
        assert.equal(context.locInView(lon, lat), false, `${lon},${lat} is out of view`);
});

test("building twice adds one SVG, ahead of what the container already holds", () => {
    const box = new FakeElement(null, "div");
    const placeholder = box.appendChild(new FakeElement(null, "span"));
    const { context, state } = loadMap({ box });

    context.buildLocationMap();
    const created = state.created;
    context.buildLocationMap();

    assert.equal(state.created, created, "the second call creates nothing");
    assert.equal(box.children.length, 2);
    assert.equal(box.children[1], placeholder);
    const svg = box.children[0];
    assert.equal(svg.tag, "svg");
    assert.equal(svg.namespace, SVG_NS);
    assert.equal(svg.attributes.viewBox, "0 0 1000 640");
});

test("land polygons use the marker's projection, to one decimal", () => {
    const box = new FakeElement(null, "div");
    const second = [[30, 40], [31, 40], [30, 41]];
    const { context } = loadMap({ box, rings: [TRIANGLE, second] });
    context.buildLocationMap();

    const points = box.findAll("polygon").map((polygon) => {
        assert.equal(polygon.namespace, SVG_NS);
        return polygon.attributes.points;
    });
    assert.deepEqual(points, [TRIANGLE, second].map((ring) =>
        ring.map((point) => expectedXY(point).map((n) => n.toFixed(1)).join(",")).join(" ")));
    assert.match(points[0], /^0\.0,0\.0 1000\.0,640\.0 250\.0,\d+\.\d$/);
});

test("the marker is built hidden, on top of the land", () => {
    const box = new FakeElement(null, "div");
    const { context } = loadMap({ box });
    context.buildLocationMap();

    const layers = box.children[0].children;
    assert.equal(layers.length, 2);
    assert.equal(layers[0].findAll("polygon").length, 1, "the land is drawn first");
    assert.equal(layers[1].id, "loc-marker");
    assert.equal(layers[1].style.display, "none");
    assert.equal(layers[1].findAll("circle").length, 2);
});

test("without a container nothing is built, and a later call can still build", () => {
    const { context, state } = loadMap({ box: null });
    context.buildLocationMap();
    assert.equal(state.created, 0);

    state.box = new FakeElement(null, "div");
    context.buildLocationMap();
    assert.equal(state.box.findAll("svg").length, 1);
});
