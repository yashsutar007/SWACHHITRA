#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
    isValidCoordinatePair,
    resolveComplaintMapLocation
} = require("../utils/complaintMapLocation");

const root = path.resolve(__dirname, "../..");
const controllerSource = fs.readFileSync(
    path.join(root, "server/controllers/inspectorController.js"),
    "utf8"
);
const dashboardSource = fs.readFileSync(
    path.join(root, "client/inspectorDash/inspectorDash.js"),
    "utf8"
);
const dashboardHtml = fs.readFileSync(
    path.join(root, "client/inspectorDash/inspectorDash.html"),
    "utf8"
);

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`PASS ${name}`);
    } catch (error) {
        failed += 1;
        console.error(`FAIL ${name}: ${error.message}`);
    }
}

test("valid coordinate pair accepts numeric strings", () => {
    assert.equal(isValidCoordinatePair("16.7050000", "74.2433000"), true);
});

test("valid coordinate pair accepts zero-valued coordinates", () => {
    assert.equal(isValidCoordinatePair(0, 0), true);
});

test("null, empty, non-numeric and out-of-range coordinates are rejected", () => {
    assert.equal(isValidCoordinatePair(null, null), false);
    assert.equal(isValidCoordinatePair("", "74.2"), false);
    assert.equal(isValidCoordinatePair("north", "74.2"), false);
    assert.equal(isValidCoordinatePair(91, 74.2), false);
    assert.equal(isValidCoordinatePair(16.7, 181), false);
});

test("complaint-specific coordinates take precedence over profile coordinates", () => {
    assert.deepEqual(
        resolveComplaintMapLocation({
            complaintLatitude: "16.7000000",
            complaintLongitude: "74.2000000",
            citizenAddressLatitude: "16.8000000",
            citizenAddressLongitude: "74.3000000"
        }),
        {
            latitude: 16.7,
            longitude: 74.2,
            source: "complaint_location"
        }
    );
});

test("missing complaint coordinates fall back to saved Citizen address pin", () => {
    assert.deepEqual(
        resolveComplaintMapLocation({
            complaintLatitude: null,
            complaintLongitude: null,
            citizenAddressLatitude: "16.7050000",
            citizenAddressLongitude: "74.2433000"
        }),
        {
            latitude: 16.705,
            longitude: 74.2433,
            source: "citizen_profile"
        }
    );
});

test("incomplete complaint pair does not mix with profile coordinates", () => {
    assert.deepEqual(
        resolveComplaintMapLocation({
            complaintLatitude: 16.7,
            complaintLongitude: null,
            citizenAddressLatitude: 16.8,
            citizenAddressLongitude: 74.3
        }),
        {
            latitude: 16.8,
            longitude: 74.3,
            source: "citizen_profile"
        }
    );
});

test("invalid complaint pair falls back only to a fully valid profile pair", () => {
    assert.deepEqual(
        resolveComplaintMapLocation({
            complaintLatitude: 120,
            complaintLongitude: 74.2,
            citizenAddressLatitude: 16.8,
            citizenAddressLongitude: 74.3
        }),
        {
            latitude: 16.8,
            longitude: 74.3,
            source: "citizen_profile"
        }
    );
});

test("no valid source returns no map location", () => {
    assert.equal(
        resolveComplaintMapLocation({
            complaintLatitude: null,
            complaintLongitude: null,
            citizenAddressLatitude: null,
            citizenAddressLongitude: null
        }),
        null
    );
});

test("Inspector complaints query joins the complaint owner's saved profile", () => {
    assert.match(controllerSource, /LEFT JOIN user_profiles citizen_profile\s+ON citizen_profile\.user_id = c\.citizen_user_id/i);
    assert.match(controllerSource, /resolveComplaintMapLocation\(/);
    assert.match(controllerSource, /locationSource: mapLocation\?\.source \|\| null/);
});

test("Inspector complaint reads retain division, zone and ward scope filters", () => {
    assert.match(controllerSource, /scope\.scopeType === "division"[\s\S]*?AND w\.division_id = \?/);
    assert.match(controllerSource, /scope\.scopeType === "zone"[\s\S]*?AND w\.zone_id = \?/);
    assert.match(controllerSource, /scope\.scopeType === "ward"[\s\S]*?AND c\.ward_id = \?/);
});

test("Inspector map validates coordinates and draws colored complaint circles", () => {
    assert.match(dashboardSource, /function isValidMapCoordinatePair\(/);
    assert.match(dashboardSource, /L\.circleMarker\(position/);
    assert.match(dashboardSource, /getComplaintMarkerColor\(complaint\.rawStatus\)/);
    assert.match(dashboardSource, /Citizen's saved residential location/);
    assert.match(dashboardSource, /locationSource:\s*raw\?\.locationSource/);
});

test("map bounds include complaint locations", () => {
    assert.match(dashboardSource, /reports\.forEach\(complaint => \{[\s\S]*?points\.push\(\[/);
});

test("Inspector dashboard no longer displays database implementation labels", () => {
    const combined = `${dashboardSource}\n${dashboardHtml}`;
    assert.doesNotMatch(combined, /Route data from MySQL|Fleet data from MySQL|Complaint data from MySQL|collection records from MySQL|Loading database data|Database routes and vehicle locations|Collection activity returned by the database/i);
});

console.log(`\nInspector complaint-location map tests: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
