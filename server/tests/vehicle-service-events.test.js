"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
    validCoordinatePair,
    gpsDistanceMeters,
    estimateEtaMinutesFromFreshGps,
    eventLabel,
    sanitizeCitizenDetails
} = require("../services/vehicleServiceEvents");

const root = path.resolve(__dirname, "../..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");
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

const now = Date.now();

test("Coordinate validation accepts legitimate zero coordinates", () => {
    assert.equal(validCoordinatePair(0, 0), true);
    assert.equal(validCoordinatePair("18.5204", "73.8567"), true);
});

test("Coordinate validation rejects missing, malformed, and out-of-range coordinates", () => {
    assert.equal(validCoordinatePair(null, 73), false);
    assert.equal(validCoordinatePair("", 73), false);
    assert.equal(validCoordinatePair("north", 73), false);
    assert.equal(validCoordinatePair(91, 73), false);
    assert.equal(validCoordinatePair(18, 181), false);
});

test("GPS distance is finite, non-negative, and symmetric", () => {
    const forward = gpsDistanceMeters(18.5204, 73.8567, 18.5304, 73.8667);
    const backward = gpsDistanceMeters(18.5304, 73.8667, 18.5204, 73.8567);
    assert.ok(forward > 0);
    assert.ok(Math.abs(forward - backward) < 0.001);
    assert.equal(gpsDistanceMeters(0, 0, 0, 0), 0);
});

test("ETA is calculated from a fresh valid replacement-vehicle GPS fix", () => {
    const eta = estimateEtaMinutesFromFreshGps({
        latitude: 18.5204,
        longitude: 73.8567,
        lastLocationAt: new Date(now - 60 * 1000)
    }, { latitude: 18.5294, longitude: 73.8567 }, now);
    assert.ok(Number.isInteger(eta));
    assert.ok(eta >= 1 && eta <= 180);
});

test("ETA is not fabricated when replacement GPS is stale or missing", () => {
    const stale = estimateEtaMinutesFromFreshGps({
        latitude: 18.5204,
        longitude: 73.8567,
        lastLocationAt: new Date(now - 16 * 60 * 1000)
    }, { latitude: 18.5294, longitude: 73.8567 }, now);
    const missing = estimateEtaMinutesFromFreshGps({
        latitude: 18.5204,
        longitude: 73.8567,
        lastLocationAt: null
    }, { latitude: 18.5294, longitude: 73.8567 }, now);
    assert.equal(stale, null);
    assert.equal(missing, null);
});

test("ETA rejects invalid GPS coordinates", () => {
    assert.equal(estimateEtaMinutesFromFreshGps({
        latitude: 95,
        longitude: 73,
        lastLocationAt: new Date(now)
    }, { latitude: 18, longitude: 73 }, now), null);
});

test("Service event labels identify truck-full, damage, engine-off, and delay reports", () => {
    assert.match(eventLabel("truck_full"), /full/i);
    assert.match(eventLabel("vehicle_damaged"), /damaged/i);
    assert.match(eventLabel("engine_off"), /engine stopped/i);
    assert.match(eventLabel("route_delay"), /delayed/i);
});

test("Citizen-facing driver details remove control characters, HTML tags, emails, and phone numbers", () => {
    const safe = sanitizeCitizenDetails("Road blocked <script>alert(1)</script> call 9876543210 or a@example.com\nnear market");
    assert.doesNotMatch(safe, /<script>|9876543210|a@example.com/i);
    assert.match(safe, /Road blocked/);
    assert.match(safe, /contact details removed/i);
});

test("Vehicle service event migration is additive and records lifecycle plus replacement assignment", () => {
    const migration = read("database/migrations/SWACHHITRA_20261101_vehicle_service_events.sql");
    assert.match(migration, /CREATE TABLE IF NOT EXISTS `vehicle_service_events`/);
    assert.match(migration, /enum\('truck_full','vehicle_damaged','engine_off','route_delay'\)/i);
    assert.match(migration, /enum\('reported','reassigned','resolved','cancelled'\)/i);
    assert.match(migration, /replacement_assignment_id/);
    assert.match(migration, /FOREIGN KEY \(`assignment_id`\) REFERENCES `route_assignments`/);
});

test("Base schema defines the same vehicle service event table", () => {
    const schema = read("database/schema.sql");
    assert.match(schema, /CREATE TABLE IF NOT EXISTS `vehicle_service_events`/);
    assert.match(schema, /idx_vse_assignment_status/);
    assert.match(schema, /fk_vse_replacement_assignment/);
});

test("Driver breakdown endpoint is Driver-only and protected by mutation security", () => {
    const routes = read("server/routes/driverRoutes.js");
    assert.match(routes, /router\.use\(requireRole\("driver"\)\)/);
    assert.match(routes, /"\/assignments\/:assignmentId\/vehicle-issue"[\s\S]*?requireDriverMutationSecurity[\s\S]*?reportMyTruckIssue/);
});

test("Driver breakdown accepts only supported issue types and validates description", () => {
    const controller = read("server/controllers/driverController.js");
    assert.match(controller, /\['damaged', 'engine_off'\]\.includes\(issueType\)/);
    assert.match(controller, /details\.length < 5/);
    assert.match(controller, /WHERE ra\.id = \? AND ra\.driver_id = \?/);
});

test("Breakdown report marks vehicle maintenance and pauses assignment and route", () => {
    const controller = read("server/controllers/driverController.js");
    assert.match(controller, /UPDATE route_assignments SET status = 'delayed' WHERE id = \?/);
    assert.match(controller, /UPDATE routes SET status = 'delayed'/);
    assert.match(controller, /UPDATE vehicles SET status = 'maintenance'/);
    assert.match(controller, /notification_type, priority, related_route_id\)[\s\S]*?'truck_issue_report'/);
});

test("Truck-full report creates a service event, pauses collection, and notifies affected Citizens", () => {
    const controller = read("server/controllers/driverController.js");
    assert.match(controller, /event_type, details\)[\s\S]*?'truck_full'/);
    assert.match(controller, /notifyCitizensOfServiceEvent\(connection, \{[\s\S]*?eventType: 'truck_full'/);
    assert.match(controller, /dispatchCitizenPushQueue\(citizenPushQueue\)/);
});

test("Delay report sends a Citizen delay notice without promising a replacement ETA", () => {
    const controller = read("server/controllers/driverController.js");
    const service = read("server/services/vehicleServiceEvents.js");
    assert.match(controller, /event_type, details, delay_minutes\)[\s\S]*?'route_delay'/);
    assert.match(controller, /eventType: 'route_delay'/);
    assert.match(controller, /issueDetails: reason/);
    assert.match(service, /notificationType = "route_delay_citizen"/);
    assert.match(service, /Driver-reported reason:/);
    assert.match(service, /Actual arrival may change with road and operating conditions/);
});

test("Citizen recipients must be active, in the route Ward/Zone/Division, and near a pending stop", () => {
    const service = read("server/services/vehicleServiceEvents.js");
    assert.match(service, /u\.role = 'citizen'/);
    assert.match(service, /u\.status = 'active'/);
    assert.match(service, /p\.ward_id = \?/);
    assert.match(service, /p\.zone_id = \?/);
    assert.match(service, /p\.division_id = \?/);
    assert.match(service, /CITIZEN_ROUTE_STOP_RADIUS_METERS = 750/);
    assert.match(service, /status IN \('pending', 'in_progress'\)/);
});

test("Replacement Citizen notification is generated only for an assigned replacement vehicle", () => {
    const inspector = read("server/controllers/inspectorController.js");
    assert.match(inspector, /Number\(replacementVehicleId\) === Number\(previousAssignment\.vehicle_id\)/);
    assert.match(inspector, /notifyCitizensOfReplacementTruck\(connection/);
    assert.match(inspector, /replacement_assignment_id = \?/);
});

test("Inspector's actual route-edit form handles service-event replacement and sends recovery notices after commit", () => {
    const inspector = read("server/controllers/inspectorController.js");
    const client = read("client/inspectorDash/inspectorDash.js");
    const updateRoute = inspector.slice(
        inspector.indexOf("async function updateRoute(\n    req,\n    res\n) {"),
        inspector.indexOf("/*\n * ---------------------------------------------------------\n * CANCEL ROUTE")
    );
    assert.match(client, /\/api\/inspector\/routes\/\$\{routeId\}/);
    assert.match(client, /vehicle_id:\s*data\.vehicle_id/);
    assert.match(updateRoute, /getReportedVehicleServiceEvents\(/);
    assert.match(updateRoute, /REPLACEMENT_VEHICLE_REQUIRED/);
    assert.match(updateRoute, /notifyCitizensAfterReplacementAssignment\(/);
    assert.ok(updateRoute.indexOf("await connection.commit()") < updateRoute.indexOf("dispatchCitizenPushQueue(citizenPushQueue)"));
});

test("Dedicated Inspector assignment endpoint shares the same Citizen recovery workflow", () => {
    const inspector = read("server/controllers/inspectorController.js");
    const updateAssignment = inspector.slice(
        inspector.indexOf("async function updateRouteAssignment("),
        inspector.indexOf("async function removeRouteAssignment(")
    );
    assert.match(updateAssignment, /getReportedVehicleServiceEvents\(/);
    assert.match(updateAssignment, /notifyCitizensAfterReplacementAssignment\(/);
});

test("Replacement ETA uses fresh GPS and falls back honestly when GPS is not fresh", () => {
    const service = read("server/services/vehicleServiceEvents.js");
    assert.match(service, /MAX_GPS_AGE_MS = 15 \* 60 \* 1000/);
    assert.match(service, /estimateEtaMinutesFromFreshGps/);
    assert.match(service, /arrival time will be shared after the replacement driver starts live GPS sharing/);
});

test("Citizens are not told an alternative truck ETA at the moment of the original report", () => {
    const service = read("server/services/vehicleServiceEvents.js");
    const start = service.indexOf("async function notifyCitizensOfServiceEvent");
    const end = service.indexOf("async function notifyCitizensOfReplacementTruck", start);
    const initialMessages = service.slice(start, end);
    assert.match(initialMessages, /We will send another update only after a replacement truck is assigned/);
    assert.doesNotMatch(initialMessages, /within approximately \$\{etaMinutes\} minutes/);
});

test("Driver cannot restart, complete, or update collection stops while a blocking event is pending", () => {
    const controller = read("server/controllers/driverController.js");
    assert.match(controller, /VEHICLE_SERVICE_EVENT_PENDING/);
    assert.match(controller, /async function startMyAssignment[\s\S]*?vehicle_service_events[\s\S]*?VEHICLE_SERVICE_EVENT_PENDING/);
    assert.match(controller, /async function updateMyStop[\s\S]*?has_blocking_service_event[\s\S]*?VEHICLE_SERVICE_EVENT_PENDING/);
    assert.match(controller, /async function completeMyAssignment[\s\S]*?vehicle_service_events[\s\S]*?VEHICLE_SERVICE_EVENT_PENDING/);
});

test("A delay event is resolved only after the assigned Driver uploads a valid live GPS location", () => {
    const controller = read("server/controllers/driverController.js");
    const gpsBlock = controller.slice(
        controller.indexOf("async function updateMyLocation("),
        controller.indexOf("async function getMyNotifications(")
    );
    assert.match(gpsBlock, /UPDATE vehicle_service_events[\s\S]*?status = 'resolved'[\s\S]*?route_id = \?[\s\S]*?vehicle_id = \?[\s\S]*?event_type = 'route_delay'[\s\S]*?status = 'reported'/);
    assert.match(gpsBlock, /last_location_at = NOW\(\)/);
});

test("A truck-full vehicle remains unavailable after replacement assignment until an Inspector clears its status", () => {
    const inspector = read("server/controllers/inspectorController.js");
    const releaseBlock = inspector.slice(
        inspector.indexOf("async function releaseVehicleIfUnused("),
        inspector.indexOf("async function releaseDriverIfUnused(")
    );
    assert.match(releaseBlock, /status NOT IN \('inactive', 'maintenance'\)/);
    assert.match(releaseBlock, /NOT EXISTS \([\s\S]*?vehicle_service_events vse[\s\S]*?vse\.vehicle_id = vehicles\.id[\s\S]*?vse\.status IN \('reported', 'reassigned'\)[\s\S]*?vse\.event_type IN \('truck_full', 'vehicle_damaged', 'engine_off'\)/);
});

test("Inspector cannot reassign a reported full or broken truck to the same vehicle", () => {
    const inspector = read("server/controllers/inspectorController.js");
    assert.match(inspector, /REPLACEMENT_VEHICLE_REQUIRED/);
    assert.match(inspector, /Selected vehicle is in maintenance and cannot be assigned/);
    assert.match(inspector, /status NOT IN \('inactive', 'maintenance'\)/);
});

test("Replacement event and Citizen in-app notices are committed before Web Push dispatch", () => {
    const inspector = read("server/controllers/inspectorController.js");
    const section = inspector.slice(inspector.indexOf("async function updateRouteAssignment("), inspector.indexOf("async function removeRouteAssignment(", inspector.indexOf("async function updateRouteAssignment(")));
    assert.ok(section.indexOf("await connection.commit()") < section.indexOf("dispatchCitizenPushQueue(citizenPushQueue)"));
    const recoveryHelper = inspector.slice(
        inspector.indexOf("async function notifyCitizensAfterReplacementAssignment("),
        inspector.indexOf("async function updateRoute(")
    );
    assert.match(recoveryHelper, /status = 'reassigned'/);
    assert.match(recoveryHelper, /replacement_assignment_id = \?/);
});

test("Readiness requires the additive vehicle service event table", () => {
    const server = read("server/server.js");
    assert.match(server, /"vehicle_service_events"/);
});

test("Driver UI exposes issue type and reports vehicle breakdown with details", () => {
    const html = read("client/driverDash/driverDash.html");
    const js = read("client/driverDash/driverDash.js");
    const css = read("client/driverDash/driverDash.css");
    assert.match(html, /id="driverTruckIssueType"/);
    assert.match(html, /id="driverTruckIssueButton"/);
    assert.match(js, /function handleTruckIssueReport\(\)/);
    assert.match(js, /\/vehicle-issue/);
    assert.match(js, /issueType, details: details\.trim\(\)/);
    assert.match(css, /\.truck-issue-report-button/);
});


test("Driver dashboard disables route and stop actions while a vehicle service report is pending", () => {
    const client = read("client/driverDash/driverDash.js");
    assert.match(client, /const serviceEventPending = Boolean\(assignment\.hasBlockingServiceEvent\)/);
    assert.match(client, /startButton\.disabled = serviceEventPending/);
    assert.match(client, /delayButton\.disabled = serviceEventPending/);
    assert.match(client, /completeButton\.disabled = serviceEventPending/);
    assert.match(client, /Collection paused until the Inspector assigns an operational replacement vehicle/);
});

test("New static suite is included in test:static", () => {
    const pkg = JSON.parse(read("server/package.json"));
    assert.match(pkg.scripts["test:static"], /vehicle-service-events\.test\.js/);
});

console.log(`\nVehicle service event tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
