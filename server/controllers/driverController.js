"use strict";

const db = require("../config/db");
const { sendCitizenPush } = require("../services/citizenWebPush");
const {
    notifyCitizensOfServiceEvent,
    dispatchCitizenPushQueue
} = require("../services/vehicleServiceEvents");

function asNumber(value) {
    if (value === null || value === undefined || value === "") {
        return null;
    }

    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/** Parse a required numeric field without coercing null, arrays or blanks to 0. */
function parseStrictNumber(value) {
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : Number.NaN;
    }

    if (typeof value !== "string") {
        return Number.NaN;
    }

    const text = value.trim();
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
        return Number.NaN;
    }

    const number = Number(text);
    return Number.isFinite(number) ? number : Number.NaN;
}

function sendDatabaseError(res, fallbackMessage, error) {
    console.error(
        fallbackMessage,
        error?.code || "database_error"
    );

    return res.status(500).json({
        success: false,
        message: fallbackMessage
    });
}

async function getLinkedDriver(userId) {
    const [rows] = await db.execute(
        `
        SELECT
            d.id,
            d.user_id,
            d.employee_id,
            d.full_name,
            d.mobile_number,
            d.email AS driver_email,
            d.license_number,
            d.license_type,
            d.assigned_ward_id,
            d.status AS driver_status,
            u.email AS login_email,
            w.ward_number,
            w.ward_code,
            w.ward_name,
            w.status AS ward_status,
            z.id AS zone_id,
            z.zone_code,
            z.zone_name,
            z.status AS zone_status
        FROM drivers d
        INNER JOIN users u
            ON u.id = d.user_id
           AND u.id = ?
           AND u.role = 'driver'
           AND u.status = 'active'
        LEFT JOIN wards w
            ON w.id = d.assigned_ward_id
        LEFT JOIN zones z
            ON z.id = w.zone_id
        WHERE d.user_id = ?
        LIMIT 1
        `,
        [userId, userId]
    );

    return rows[0] || null;
}

function ensureDriverOperational(driver, res) {
    if (!driver) {
        res.status(409).json({
            success: false,
            code: "DRIVER_RECORD_NOT_LINKED",
            message: "Your login is not linked to a Driver Registry record. Contact your assigned Inspector."
        });
        return false;
    }

    if (driver.driver_status === "inactive") {
        res.status(403).json({
            success: false,
            code: "DRIVER_INACTIVE",
            message: "This Driver account is inactive. Contact your assigned Inspector."
        });
        return false;
    }

    if (
        !driver.assigned_ward_id ||
        !driver.ward_code ||
        driver.ward_status !== "active" ||
        !driver.zone_id ||
        driver.zone_status !== "active"
    ) {
        res.status(409).json({
            success: false,
            code: "DRIVER_SCOPE_INVALID",
            message: "Your assigned Ward or Zone is missing or inactive. Contact your assigned Inspector."
        });
        return false;
    }

    return true;
}

/**
 * GET /api/driver/me
 *
 * Driver identity is resolved only through the authenticated session's user
 * ID and drivers.user_id. The caller cannot submit a driver ID to read another
 * Driver Registry record.
 */
async function getMyDriver(req, res) {
    try {
        const userId = Number(req.currentUser?.id);

        if (!Number.isSafeInteger(userId) || userId <= 0) {
            return res.status(401).json({
                success: false,
                message: "Authentication required."
            });
        }

        const driver = await getLinkedDriver(userId);

        if (!ensureDriverOperational(driver, res)) {
            return undefined;
        }

        return res.json({
            success: true,
            driver: {
                id: Number(driver.id),
                employeeId: driver.employee_id,
                fullName: driver.full_name,
                mobileNumber: driver.mobile_number,
                email: driver.login_email,
                licenseNumber: driver.license_number,
                licenseType: driver.license_type,
                status: driver.driver_status,
                ward: {
                    id: Number(driver.assigned_ward_id),
                    number: asNumber(driver.ward_number),
                    code: driver.ward_code,
                    name: driver.ward_name
                },
                zone: {
                    id: Number(driver.zone_id),
                    code: driver.zone_code,
                    name: driver.zone_name
                }
            }
        });
    } catch (error) {
        return sendDatabaseError(
            res,
            "Unable to load the Driver account.",
            error
        );
    }
}

/**
 * GET /api/driver/assignments
 *
 * Only current assignments belonging to the Driver record linked to the
 * authenticated user are returned. Stops are fetched only for those routes.
 */
async function getMyAssignments(req, res) {
    try {
        const userId = Number(req.currentUser?.id);

        if (!Number.isSafeInteger(userId) || userId <= 0) {
            return res.status(401).json({
                success: false,
                message: "Authentication required."
            });
        }

        const driver = await getLinkedDriver(userId);

        if (!ensureDriverOperational(driver, res)) {
            return undefined;
        }

        const [assignmentRows] = await db.execute(
            `
            SELECT
                ra.id AS assignment_id,
                ra.assignment_code,
                ra.status AS assignment_status,
                ra.assigned_at,
                ra.started_at,
                ra.completed_at,
                r.id AS route_id,
                r.route_code,
                r.route_name,
                r.status AS route_status,
                r.approval_status,
                r.start_point,
                r.end_point,
                r.estimated_distance_km,
                r.estimated_duration_minutes,
                r.total_stops,
                r.completed_stops,
                r.delay_minutes,
                r.scheduled_start_time,
                r.scheduled_end_time,
                v.id AS vehicle_id,
                v.vehicle_number,
                v.registration_number,
                v.vehicle_type,
                v.status AS vehicle_status,
                EXISTS (
                    SELECT 1
                    FROM vehicle_service_events vse
                    WHERE vse.assignment_id = ra.id
                      AND vse.status = 'reported'
                      AND vse.event_type IN ('truck_full', 'vehicle_damaged', 'engine_off')
                ) AS has_blocking_service_event
            FROM route_assignments ra
            INNER JOIN routes r
                ON r.id = ra.route_id
            INNER JOIN vehicles v
                ON v.id = ra.vehicle_id
            WHERE ra.driver_id = ?
              AND ra.unassigned_at IS NULL
              AND ra.status IN ('assigned', 'active', 'delayed')
            ORDER BY ra.assigned_at DESC, ra.id DESC
            `,
            [driver.id]
        );

        if (!assignmentRows.length) {
            return res.json({
                success: true,
                assignments: []
            });
        }

        const routeIds = [
            ...new Set(
                assignmentRows.map(row => Number(row.route_id))
            )
        ];
        const placeholders = routeIds.map(() => "?").join(", ");

        const [stopRows] = await db.execute(
            `
            SELECT
                rs.id,
                rs.route_id,
                rs.stop_order,
                rs.stop_name,
                rs.address,
                rs.latitude,
                rs.longitude,
                rs.status,
                rs.collected_at
            FROM route_stops rs
            WHERE rs.route_id IN (${placeholders})
              AND EXISTS (
                  SELECT 1
                  FROM route_assignments owned_ra
                  WHERE owned_ra.route_id = rs.route_id
                    AND owned_ra.driver_id = ?
                    AND owned_ra.unassigned_at IS NULL
                    AND owned_ra.status IN ('assigned', 'active', 'delayed')
              )
            ORDER BY rs.route_id, rs.stop_order
            `,
            [...routeIds, driver.id]
        );

        const stopsByRoute = new Map();
        for (const stop of stopRows) {
            const routeId = Number(stop.route_id);
            if (!stopsByRoute.has(routeId)) {
                stopsByRoute.set(routeId, []);
            }

            stopsByRoute.get(routeId).push({
                id: Number(stop.id),
                order: Number(stop.stop_order),
                name: stop.stop_name,
                address: stop.address,
                latitude: asNumber(stop.latitude),
                longitude: asNumber(stop.longitude),
                status: stop.status,
                collectedAt: stop.collected_at
                    ? new Date(stop.collected_at).toISOString()
                    : null
            });
        }

        return res.json({
            success: true,
            assignments: assignmentRows.map(row => ({
                id: Number(row.assignment_id),
                code: row.assignment_code,
                status: row.assignment_status,
                assignedAt: row.assigned_at
                    ? new Date(row.assigned_at).toISOString()
                    : null,
                startedAt: row.started_at
                    ? new Date(row.started_at).toISOString()
                    : null,
                completedAt: row.completed_at
                    ? new Date(row.completed_at).toISOString()
                    : null,
                route: {
                    id: Number(row.route_id),
                    code: row.route_code,
                    name: row.route_name,
                    status: row.route_status,
                    approvalStatus: row.approval_status,
                    startPoint: row.start_point,
                    endPoint: row.end_point,
                    estimatedDistanceKm: asNumber(row.estimated_distance_km),
                    estimatedDurationMinutes: asNumber(row.estimated_duration_minutes),
                    totalStops: Number(row.total_stops || 0),
                    completedStops: Number(row.completed_stops || 0),
                    delayMinutes: Number(row.delay_minutes || 0),
                    scheduledStartTime: row.scheduled_start_time,
                    scheduledEndTime: row.scheduled_end_time,
                    stops: stopsByRoute.get(Number(row.route_id)) || []
                },
                vehicle: {
                    id: Number(row.vehicle_id),
                    number: row.vehicle_number,
                    registrationNumber: row.registration_number,
                    type: row.vehicle_type,
                    status: row.vehicle_status
                },
                hasBlockingServiceEvent: Boolean(row.has_blocking_service_event)
            }))
        });
    } catch (error) {
        return sendDatabaseError(
            res,
            "Unable to load Driver assignments.",
            error
        );
    }
}



function validPositiveId(value) {
    let number;
    if (typeof value === "number") {
        number = value;
    } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
        number = Number(value.trim());
    } else {
        return null;
    }
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function validDelayMinutes(value) {
    const number = parseStrictNumber(value);
    return Number.isInteger(number) && number >= 1 && number <= 1440 ? number : null;
}

async function loadOwnedAssignment(connection, assignmentId, driverId) {
    const [rows] = await connection.execute(
        `SELECT
            ra.id, ra.route_id, ra.vehicle_id, ra.driver_id, ra.assigned_by,
            ra.status AS assignment_status, ra.started_at,
            r.ward_id, r.zone_id, r.division_id,
            r.route_code, r.route_name,
            r.estimated_duration_minutes, r.estimated_distance_km,
            r.status AS route_status, r.approval_status,
            v.status AS vehicle_status, v.vehicle_number,
            w.ward_number, w.ward_name, w.status AS ward_status,
            w.zone_id AS ward_zone_id, w.division_id AS ward_division_id,
            z.status AS zone_status
         FROM route_assignments ra
         INNER JOIN routes r ON r.id = ra.route_id
         INNER JOIN vehicles v ON v.id = ra.vehicle_id
         LEFT JOIN wards w ON w.id = r.ward_id
         LEFT JOIN zones z ON z.id = r.zone_id
         WHERE ra.id = ? AND ra.driver_id = ? AND ra.unassigned_at IS NULL
         LIMIT 1 FOR UPDATE`,
        [assignmentId, driverId]
    );
    return rows[0] || null;
}

/**
 * Straight-line distance between two GPS coordinates in metres.
 */
function gpsDistanceMeters(lat1, lon1, lat2, lon2) {
    const radians = value => value * Math.PI / 180;
    const phi1 = radians(lat1);
    const phi2 = radians(lat2);
    const deltaPhi = radians(lat2 - lat1);
    const deltaLambda = radians(lon2 - lon1);
    const a = Math.sin(deltaPhi / 2) ** 2 +
        Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

// A resident is considered in the local route area only when their saved,
// geocoded service address is within this radius of an uncompleted stop.
const CITIZEN_ROUTE_STOP_RADIUS_METERS = 750;
const GPS_ANNOUNCEMENT_DEDUPE_SECONDS = 20;

/**
 * Notify only Citizens whose confirmed Ward/Zone/Division match the active
 * assignment and whose saved address pin is close to an uncompleted route stop.
 * The browser must explicitly mark the first real GPS upload for each
 * start/resume session with announceStart=true. Simulated positions never call
 * this path. No Citizen address or coordinates are inserted into notifications.
 */
async function notifyNearbyCitizensOnGpsResume(connection, assignment, driver, gps, pushQueue = []) {
    const wardId = Number(assignment?.ward_id);
    const zoneId = Number(assignment?.zone_id);
    const divisionId = Number(assignment?.division_id ?? assignment?.ward_division_id);

    if (
        !Number.isSafeInteger(wardId) || wardId <= 0 ||
        !Number.isSafeInteger(zoneId) || zoneId <= 0 ||
        !Number.isSafeInteger(divisionId) || divisionId <= 0 ||
        assignment.ward_status !== 'active' ||
        assignment.zone_status !== 'active' ||
        assignment.division_status !== 'active' ||
        Number(assignment.ward_zone_id) !== zoneId ||
        Number(assignment.ward_division_id) !== divisionId
    ) {
        return 0;
    }

    const routeId = Number(assignment.route_id);
    const [stopRows] = await connection.execute(
        `SELECT stop_order, latitude, longitude
         FROM route_stops
         WHERE route_id = ?
           AND status IN ('pending', 'in_progress')
           AND latitude IS NOT NULL
           AND longitude IS NOT NULL
         ORDER BY stop_order ASC`,
        [routeId]
    );

    const stops = stopRows.map(row => ({
        order: Number(row.stop_order),
        latitude: Number(row.latitude),
        longitude: Number(row.longitude)
    })).filter(stop =>
        Number.isFinite(stop.latitude) && stop.latitude >= -90 && stop.latitude <= 90 &&
        Number.isFinite(stop.longitude) && stop.longitude >= -180 && stop.longitude <= 180
    );

    // If route stops do not have real coordinates, do not guess which local
    // Citizens should be notified or invent a location-specific ETA.
    if (!stops.length) return 0;

    const [citizens] = await connection.execute(
        `SELECT DISTINCT
             u.id AS user_id,
             citizen_profile.address_latitude,
             citizen_profile.address_longitude
         FROM users u
         INNER JOIN user_profiles citizen_profile
            ON citizen_profile.user_id = u.id
         INNER JOIN wards resident_ward
            ON resident_ward.id = citizen_profile.ward_id
           AND resident_ward.zone_id = citizen_profile.zone_id
           AND resident_ward.division_id = citizen_profile.division_id
           AND resident_ward.status = 'active'
         INNER JOIN zones resident_zone
            ON resident_zone.id = resident_ward.zone_id
           AND resident_zone.status = 'active'
         INNER JOIN divisions resident_division
            ON resident_division.id = resident_ward.division_id
           AND resident_division.status = 'active'
         WHERE u.role = 'citizen'
           AND u.status = 'active'
           AND citizen_profile.ward_id = ?
           AND citizen_profile.zone_id = ?
           AND citizen_profile.division_id = ?
           AND citizen_profile.address_latitude IS NOT NULL
           AND citizen_profile.address_longitude IS NOT NULL
         ORDER BY u.id`,
        [wardId, zoneId, divisionId]
    );

    if (!citizens.length) return 0;

    // Avoid duplicates if the initial GPS upload succeeds on the server but
    // the browser loses the response and retries its start/resume announcement.
    const [recentRows] = await connection.execute(
        `SELECT DISTINCT recipient_user_id
         FROM notifications
         WHERE related_route_id = ?
           AND notification_type = 'route_start_eta'
           AND created_at >= DATE_SUB(NOW(), INTERVAL ${GPS_ANNOUNCEMENT_DEDUPE_SECONDS} SECOND)`,
        [routeId]
    );
    const recentlyNotified = new Set(
        recentRows.map(row => Number(row.recipient_user_id))
    );

    const driverLat = Number(gps.latitude);
    const driverLon = Number(gps.longitude);
    const routeLabel = assignment.route_code || assignment.route_name || `Route ${routeId}`;
    const wardLabel = `Ward ${assignment.ward_number ?? wardId}${assignment.ward_name ? ` — ${assignment.ward_name}` : ''}`;
    const vehicleLabel = assignment.vehicle_number || `vehicle ${assignment.vehicle_id}`;
    let notificationsCreated = 0;

    for (const citizen of citizens) {
        const citizenLat = Number(citizen.address_latitude);
        const citizenLon = Number(citizen.address_longitude);
        if (
            !Number.isFinite(citizenLat) || citizenLat < -90 || citizenLat > 90 ||
            !Number.isFinite(citizenLon) || citizenLon < -180 || citizenLon > 180
        ) continue;

        // Find an uncompleted stop that serves this Citizen's immediate area.
        let nearestAreaStop = null;
        let nearestAddressToStopMeters = Infinity;
        for (const stop of stops) {
            const addressToStopMeters = gpsDistanceMeters(
                citizenLat, citizenLon, stop.latitude, stop.longitude
            );
            if (addressToStopMeters < nearestAddressToStopMeters) {
                nearestAddressToStopMeters = addressToStopMeters;
                nearestAreaStop = stop;
            }
        }

        if (
            !nearestAreaStop ||
            nearestAddressToStopMeters > CITIZEN_ROUTE_STOP_RADIUS_METERS
        ) continue;

        const userId = Number(citizen.user_id);
        if (!Number.isSafeInteger(userId) || userId <= 0 || recentlyNotified.has(userId)) {
            continue;
        }

        // Approximate from the current real GPS point to the next stop serving
        // this address area. A 1.4x road allowance and 20 km/h urban planning
        // speed are used; this is not turn-by-turn/traffic-aware navigation.
        const straightLineMeters = gpsDistanceMeters(
            driverLat, driverLon,
            nearestAreaStop.latitude, nearestAreaStop.longitude
        );
        const roadAdjustedKm = (straightLineMeters / 1000) * 1.4;
        const etaMinutes = Math.max(1, Math.min(180, Math.ceil(roadAdjustedKm * 3)));
        const message =
            `Vehicle ${vehicleLabel} has started or resumed live GPS sharing on ${routeLabel} in ${wardLabel}. ` +
            `The truck is estimated to reach the collection point serving your nearby area in approximately ${etaMinutes} minutes. ` +
            `This is a GPS-distance estimate; road layout and traffic may change the actual arrival time.`;

        const title = `Collection truck approaching your area — ${wardLabel}`;
        const [insertResult] = await connection.execute(
            `INSERT INTO notifications
                (recipient_user_id, title, message, notification_type, priority, related_route_id)
             VALUES (?, ?, ?, 'route_start_eta', 'medium', ?)`,
            [userId, title, message, routeId]
        );
        pushQueue.push({
            userId,
            notification: {
                id: Number(insertResult.insertId),
                title,
                message,
                type: "route_start_eta"
            }
        });
        recentlyNotified.add(userId);
        notificationsCreated += 1;
    }

    return notificationsCreated;
}

async function startMyAssignment(req, res) {
    const assignmentId = validPositiveId(req.params.assignmentId);
    if (!assignmentId) return res.status(400).json({ success: false, message: "Invalid assignment ID." });

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const driver = await getLinkedDriver(Number(req.currentUser?.id));
        if (!driver || driver.driver_status === "inactive" || !driver.assigned_ward_id) {
            await connection.rollback();
            return res.status(403).json({ success: false, message: "An active linked Driver Registry record is required." });
        }
        const assignment = await loadOwnedAssignment(connection, assignmentId, Number(driver.id));
        if (!assignment) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: "Assignment not found for this Driver." });
        }
        if (!["assigned", "delayed", "active"].includes(assignment.assignment_status)) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: "This assignment cannot be started in its current state." });
        }
        if (["cancelled", "completed"].includes(assignment.route_status) || assignment.approval_status === "rejected") {
            await connection.rollback();
            return res.status(409).json({ success: false, message: "This route is cancelled, completed, or rejected." });
        }
        if (["maintenance", "inactive"].includes(assignment.vehicle_status)) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: "The assigned vehicle is not operational." });
        }
        const [blockingEvents] = await connection.execute(
            `SELECT id FROM vehicle_service_events
             WHERE assignment_id = ?
               AND status = 'reported'
               AND event_type IN ('truck_full', 'vehicle_damaged', 'engine_off')
             LIMIT 1 FOR UPDATE`,
            [assignmentId]
        );
        if (blockingEvents.length) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                code: "VEHICLE_SERVICE_EVENT_PENDING",
                message: "This route is paused while the Inspector reviews the truck-full or vehicle-issue report. Wait for reassignment before continuing."
            });
        }

        await connection.execute(
            `UPDATE route_assignments SET status = 'active', started_at = COALESCE(started_at, NOW()) WHERE id = ?`,
            [assignmentId]
        );
        await connection.execute(
            `UPDATE routes SET status = 'active' WHERE id = ? AND status NOT IN ('completed', 'cancelled')`,
            [assignment.route_id]
        );
        await connection.execute(
            `UPDATE vehicles SET status = 'en_route' WHERE id = ? AND status NOT IN ('maintenance', 'inactive')`,
            [assignment.vehicle_id]
        );
        await connection.execute(
            `UPDATE drivers SET status = 'assigned' WHERE id = ? AND status <> 'inactive'`,
            [driver.id]
        );

        // Citizen ETA alerts are sent only after the first valid live GPS upload
        // for this start/resume session, not merely when the route status changes.
        await connection.commit();
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
        return res.json({
            success: true,
            message: "Route started.",
            assignmentId
        });
    } catch (error) {
        try { await connection.rollback(); } catch {}
        return sendDatabaseError(res, "Unable to start this route.", error);
    } finally {
        connection.release();
    }
}

async function updateMyStop(req, res) {
    const stopId = validPositiveId(req.params.stopId);
    const status = String(req.body?.status || "").trim().toLowerCase();
    const notes = String(req.body?.notes || "").trim().slice(0, 1000);
    if (!stopId) return res.status(400).json({ success: false, message: "Invalid stop ID." });
    if (!["collected", "skipped"].includes(status)) {
        return res.status(400).json({ success: false, message: "Stop status must be collected or skipped." });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const driver = await getLinkedDriver(Number(req.currentUser?.id));
        if (!driver || driver.driver_status === "inactive") {
            await connection.rollback();
            return res.status(403).json({ success: false, message: "An active Driver account is required." });
        }
        const [rows] = await connection.execute(
            `SELECT rs.id, rs.route_id, rs.status AS stop_status, r.ward_id,
                    ra.id AS assignment_id, ra.vehicle_id, ra.status AS assignment_status,
                    v.status AS vehicle_status,
                    EXISTS (
                        SELECT 1 FROM vehicle_service_events vse
                        WHERE vse.assignment_id = ra.id
                          AND vse.status = 'reported'
                          AND vse.event_type IN ('truck_full', 'vehicle_damaged', 'engine_off')
                    ) AS has_blocking_service_event
             FROM route_stops rs
             INNER JOIN routes r ON r.id = rs.route_id
             INNER JOIN route_assignments ra ON ra.route_id = r.id
             INNER JOIN vehicles v ON v.id = ra.vehicle_id
             WHERE rs.id = ? AND ra.driver_id = ? AND ra.unassigned_at IS NULL
               AND ra.status IN ('active', 'delayed')
             ORDER BY ra.id DESC LIMIT 1 FOR UPDATE`,
            [stopId, driver.id]
        );
        const stop = rows[0];
        if (!stop) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: "Stop not found on an active assignment belonging to this Driver." });
        }
        if (["maintenance", "inactive"].includes(String(stop.vehicle_status).toLowerCase()) ||
            Boolean(stop.has_blocking_service_event)) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                code: "VEHICLE_SERVICE_EVENT_PENDING",
                message: "Collection updates are paused until the Inspector reviews the vehicle issue and assigns the remaining route."
            });
        }
        if (!["pending", "in_progress"].includes(stop.stop_status)) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: "This stop has already been processed or cannot be updated." });
        }

        const timestamp = status === "collected" ? new Date() : null;
        await connection.execute(
            `UPDATE route_stops SET status = ?, collected_at = ? WHERE id = ?`,
            [status, timestamp, stopId]
        );

        const [existing] = await connection.execute(
            `SELECT id FROM collections WHERE route_stop_id = ? ORDER BY id DESC LIMIT 1 FOR UPDATE`,
            [stopId]
        );
        if (existing.length) {
            await connection.execute(
                `UPDATE collections SET status = ?, notes = ?, collected_at = ? WHERE id = ?`,
                [status, notes || null, timestamp, existing[0].id]
            );
        } else {
            await connection.execute(
                `INSERT INTO collections
                    (route_id, route_stop_id, ward_id, vehicle_id, driver_id, collection_date,
                     waste_tons, status, notes, collected_at)
                 VALUES (?, ?, ?, ?, ?, UTC_DATE(), 0.00, ?, ?, ?)`,
                [stop.route_id, stopId, stop.ward_id, stop.vehicle_id, driver.id, status, notes || null, timestamp]
            );
        }

        const [counts] = await connection.execute(
            `SELECT COUNT(*) AS total_stops,
                    SUM(status = 'collected') AS collected_stops,
                    SUM(status IN ('collected', 'skipped')) AS processed_stops
             FROM route_stops WHERE route_id = ?`,
            [stop.route_id]
        );
        await connection.execute(
            `UPDATE routes SET total_stops = ?, completed_stops = ? WHERE id = ?`,
            [Number(counts[0]?.total_stops || 0), Number(counts[0]?.collected_stops || 0), stop.route_id]
        );
        await connection.commit();
        return res.json({
            success: true,
            message: status === "collected" ? "Collection recorded." : "Stop marked as skipped.",
            stopId, status,
            processedStops: Number(counts[0]?.processed_stops || 0),
            totalStops: Number(counts[0]?.total_stops || 0)
        });
    } catch (error) {
        try { await connection.rollback(); } catch {}
        return sendDatabaseError(res, "Unable to update this collection stop.", error);
    } finally {
        connection.release();
    }
}

async function getActiveInspectorRecipient(connection, assignment) {
    const [rows] = await connection.execute(
        `SELECT u.id AS inspector_user_id, p.full_name AS inspector_name
         FROM users u
         INNER JOIN user_profiles p ON p.user_id = u.id
         INNER JOIN divisions divs
            ON divs.id = p.division_id AND divs.status = 'active'
         INNER JOIN wards w
            ON w.id = p.ward_id
           AND w.division_id = p.division_id
           AND w.status = 'active'
         INNER JOIN zones z
            ON z.id = w.zone_id AND z.status = 'active'
         WHERE u.role = 'sanitary_inspector'
           AND u.status = 'active'
           AND p.ward_id = ?
           AND p.division_id = ?
         ORDER BY CASE WHEN u.id = ? THEN 0 ELSE 1 END, u.id ASC
         LIMIT 1 FOR UPDATE`,
        [Number(assignment.ward_id), Number(assignment.division_id), Number(assignment.assigned_by)]
    );
    return rows[0] || null;
}

async function hasOpenBlockingServiceEvent(connection, assignmentId) {
    const [rows] = await connection.execute(
        `SELECT id, event_type
         FROM vehicle_service_events
         WHERE assignment_id = ?
           AND status = 'reported'
           AND event_type IN ('truck_full', 'vehicle_damaged', 'engine_off')
         LIMIT 1 FOR UPDATE`,
        [Number(assignmentId)]
    );
    return rows[0] || null;
}

async function reportMyAssignmentDelay(req, res) {
    const assignmentId = validPositiveId(req.params.assignmentId);
    const delayMinutes = validDelayMinutes(req.body?.delayMinutes);
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    if (!assignmentId) return res.status(400).json({ success: false, message: 'Invalid assignment ID.' });
    if (!delayMinutes) return res.status(400).json({ success: false, message: 'Delay must be between 1 and 1440 minutes.' });
    if (reason.length < 5) return res.status(400).json({ success: false, message: 'Enter a delay reason of at least 5 characters.' });

    const connection = await db.getConnection();
    let citizenPushQueue = [];
    let citizenNotificationsCreated = 0;
    try {
        await connection.beginTransaction();
        const driver = await getLinkedDriver(Number(req.currentUser?.id));
        if (!driver || driver.driver_status === 'inactive') {
            await connection.rollback();
            return res.status(403).json({ success: false, message: 'An active Driver account is required.' });
        }
        const assignment = await loadOwnedAssignment(connection, assignmentId, Number(driver.id));
        if (!assignment || !['assigned', 'active', 'delayed'].includes(assignment.assignment_status)) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: 'An open assignment belonging to this Driver was not found.' });
        }
        if (['completed', 'cancelled'].includes(assignment.route_status)) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: 'A completed or cancelled route cannot be delayed.' });
        }
        const blockingEvent = await hasOpenBlockingServiceEvent(connection, assignmentId);
        if (blockingEvent) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                code: 'VEHICLE_SERVICE_EVENT_PENDING',
                message: 'A truck-full or vehicle-issue report is already awaiting Inspector action.'
            });
        }
        const [existingDelay] = await connection.execute(
            `SELECT id FROM vehicle_service_events
             WHERE assignment_id = ? AND event_type = 'route_delay' AND status = 'reported'
             LIMIT 1 FOR UPDATE`,
            [assignmentId]
        );
        if (existingDelay.length) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                code: 'ROUTE_DELAY_REPORT_PENDING',
                message: 'A delay report for this assignment is already awaiting Inspector review.'
            });
        }

        const inspector = await getActiveInspectorRecipient(connection, assignment);
        if (!inspector) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                message: 'No active Sanitary Inspector is assigned to this Ward. Contact the Assistant Commissioner.'
            });
        }

        await connection.execute(`UPDATE route_assignments SET status = 'delayed' WHERE id = ?`, [assignmentId]);
        await connection.execute(
            `UPDATE routes SET status = 'delayed', delay_minutes = GREATEST(delay_minutes, ?) WHERE id = ?`,
            [delayMinutes, assignment.route_id]
        );
        await connection.execute(
            `UPDATE vehicles SET status = 'delayed' WHERE id = ? AND status NOT IN ('maintenance', 'inactive')`,
            [assignment.vehicle_id]
        );

        await connection.execute(
            `INSERT INTO vehicle_service_events
                (assignment_id, route_id, vehicle_id, driver_id, reported_by_user_id,
                 inspector_user_id, event_type, details, delay_minutes)
             VALUES (?, ?, ?, ?, ?, ?, 'route_delay', ?, ?)`,
            [assignmentId, Number(assignment.route_id), Number(assignment.vehicle_id),
             Number(driver.id), Number(req.currentUser.id), Number(inspector.inspector_user_id),
             reason, delayMinutes]
        );
        await connection.execute(
            `INSERT INTO notifications
                (recipient_user_id, title, message, notification_type, priority, related_route_id)
             VALUES (?, ?, ?, 'driver_delay_report', 'high', ?)`,
            [Number(inspector.inspector_user_id), 'Driver reported a route delay',
             `Driver ${driver.full_name} reported an approximately ${delayMinutes}-minute delay for ${assignment.route_code || `route ${assignment.route_id}`}. Reason: ${reason}`,
             Number(assignment.route_id)]
        );

        const citizenNotice = await notifyCitizensOfServiceEvent(connection, {
            routeId: Number(assignment.route_id),
            eventType: 'route_delay',
            delayMinutes,
            issueDetails: reason
        });
        citizenNotificationsCreated = citizenNotice.created;
        citizenPushQueue = citizenNotice.pushQueue;

        await connection.commit();
        void dispatchCitizenPushQueue(citizenPushQueue);
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(201).json({
            success: true,
            message: 'Delay report sent to the Inspector and affected nearby Citizens.',
            delayMinutes,
            citizenNotificationsCreated
        });
    } catch (error) {
        try { await connection.rollback(); } catch {}
        return sendDatabaseError(res, 'Unable to report this delay.', error);
    } finally {
        connection.release();
    }
}

/**
 * POST /api/driver/assignments/:assignmentId/truck-full
 *
 * Report that the vehicle on the authenticated Driver's active assignment is
 * full. The recipient is resolved from the current active Inspector scope for
 * the same Ward/Division, preferring the Inspector who created the assignment.
 * The notification and all checks are committed together.
 */
async function reportMyTruckFull(req, res) {
    const assignmentId = validPositiveId(req.params.assignmentId);
    if (!assignmentId) return res.status(400).json({ success: false, message: 'Invalid assignment ID.' });

    const userId = Number(req.currentUser?.id);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const connection = await db.getConnection();
    let citizenPushQueue = [];
    let citizenNotificationsCreated = 0;
    try {
        await connection.beginTransaction();
        const driver = await getLinkedDriver(userId);
        if (!driver || driver.driver_status === 'inactive') {
            await connection.rollback();
            return res.status(403).json({ success: false, message: 'An active linked Driver Registry account is required.' });
        }
        const assignment = await loadOwnedAssignment(connection, assignmentId, Number(driver.id));
        if (!assignment) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: 'An active assignment belonging to this Driver was not found.' });
        }
        if (Number(assignment.ward_id) !== Number(driver.assigned_ward_id) || assignment.ward_status !== 'active') {
            await connection.rollback();
            return res.status(409).json({ success: false, message: 'The selected route is not within your current active Ward assignment.' });
        }
        if (!['active', 'delayed'].includes(String(assignment.assignment_status).toLowerCase()) ||
            !['active', 'delayed'].includes(String(assignment.route_status).toLowerCase()) ||
            assignment.approval_status === 'rejected') {
            await connection.rollback();
            return res.status(409).json({ success: false, message: 'Start the route before reporting that the truck is full.' });
        }
        if (['maintenance', 'inactive'].includes(String(assignment.vehicle_status).toLowerCase())) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: 'The assigned vehicle is not operational.' });
        }

        const inspector = await getActiveInspectorRecipient(connection, assignment);
        if (!inspector) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                message: 'No active Inspector is assigned to this Ward. Contact the Assistant Commissioner.'
            });
        }
        const blockingEvent = await hasOpenBlockingServiceEvent(connection, assignmentId);
        if (blockingEvent) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                code: 'VEHICLE_SERVICE_EVENT_PENDING',
                message: 'A truck-full or vehicle-issue report for this assignment is already awaiting Inspector action.'
            });
        }

        const vehicleDescription = assignment.vehicle_number || `vehicle ${assignment.vehicle_id}`;
        const wardLabel = `Ward ${assignment.ward_number ?? assignment.ward_id}${assignment.ward_name ? ` — ${assignment.ward_name}` : ''}`;
        const routeLabel = `${assignment.route_code || `Route ${assignment.route_id}`}${assignment.route_name ? ` — ${assignment.route_name}` : ''}`;
        const message = `Driver ${driver.full_name} reports that vehicle ${vehicleDescription} is full in ${wardLabel} while serving ${routeLabel}. Assignment ID: ${assignmentId}. Please review the remaining stops and assign another available truck and driver to this route.`;

        await connection.execute(
            `UPDATE route_assignments SET status = 'delayed' WHERE id = ?`,
            [assignmentId]
        );
        await connection.execute(
            `UPDATE routes SET status = 'delayed' WHERE id = ? AND status NOT IN ('completed', 'cancelled')`,
            [Number(assignment.route_id)]
        );
        await connection.execute(
            `UPDATE vehicles SET status = 'delayed' WHERE id = ? AND status NOT IN ('maintenance', 'inactive')`,
            [Number(assignment.vehicle_id)]
        );
        await connection.execute(
            `INSERT INTO vehicle_service_events
                (assignment_id, route_id, vehicle_id, driver_id, reported_by_user_id,
                 inspector_user_id, event_type, details)
             VALUES (?, ?, ?, ?, ?, ?, 'truck_full', ?)`,
            [assignmentId, Number(assignment.route_id), Number(assignment.vehicle_id),
             Number(driver.id), userId, Number(inspector.inspector_user_id),
             'Driver reported that the truck reached full collection capacity.']
        );
        const [insertResult] = await connection.execute(
            `INSERT INTO notifications
                (recipient_user_id, title, message, notification_type, priority, related_route_id)
             VALUES (?, ?, ?, 'truck_full_report', 'high', ?)`,
            [Number(inspector.inspector_user_id), `Truck full — ${wardLabel}`, message, Number(assignment.route_id)]
        );

        const citizenNotice = await notifyCitizensOfServiceEvent(connection, {
            routeId: Number(assignment.route_id),
            eventType: 'truck_full'
        });
        citizenNotificationsCreated = citizenNotice.created;
        citizenPushQueue = citizenNotice.pushQueue;

        await connection.commit();
        void dispatchCitizenPushQueue(citizenPushQueue);
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(201).json({
            success: true,
            message: `Truck-full report sent to Inspector ${inspector.inspector_name || 'assigned to this Ward'}. Affected nearby Citizens were notified without an alternative-truck ETA.`,
            notificationId: Number(insertResult.insertId),
            assignmentId: Number(assignment.assignment_id || assignmentId),
            citizenNotificationsCreated
        });
    } catch (error) {
        try { await connection.rollback(); } catch {}
        return sendDatabaseError(res, 'Unable to send the truck-full report.', error);
    } finally {
        connection.release();
    }
}

/**
 * POST /api/driver/assignments/:assignmentId/vehicle-issue
 * Reports a vehicle breakdown. The vehicle is placed in maintenance and the
 * route is paused until the Inspector assigns another available vehicle.
 */
async function reportMyTruckIssue(req, res) {
    const assignmentId = validPositiveId(req.params.assignmentId);
    const issueType = String(req.body?.issueType || '').trim().toLowerCase();
    const details = String(req.body?.details || '').trim().slice(0, 500);
    if (!assignmentId) return res.status(400).json({ success: false, message: 'Invalid assignment ID.' });
    if (!['damaged', 'engine_off'].includes(issueType)) {
        return res.status(400).json({ success: false, code: 'VEHICLE_ISSUE_TYPE_INVALID', message: 'Choose vehicle damaged or engine stopped.' });
    }
    if (details.length < 5) {
        return res.status(400).json({ success: false, code: 'VEHICLE_ISSUE_DETAILS_REQUIRED', message: 'Describe the vehicle issue in at least 5 characters.' });
    }

    const userId = Number(req.currentUser?.id);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const connection = await db.getConnection();
    let citizenPushQueue = [];
    let citizenNotificationsCreated = 0;
    try {
        await connection.beginTransaction();
        const driver = await getLinkedDriver(userId);
        if (!driver || driver.driver_status === 'inactive') {
            await connection.rollback();
            return res.status(403).json({ success: false, message: 'An active linked Driver Registry account is required.' });
        }
        const assignment = await loadOwnedAssignment(connection, assignmentId, Number(driver.id));
        if (!assignment || !['active', 'delayed'].includes(String(assignment.assignment_status).toLowerCase()) ||
            !['active', 'delayed'].includes(String(assignment.route_status).toLowerCase())) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: 'Start the assigned route before reporting a vehicle breakdown.' });
        }
        if (Number(assignment.ward_id) !== Number(driver.assigned_ward_id) || assignment.ward_status !== 'active') {
            await connection.rollback();
            return res.status(409).json({ success: false, message: 'The selected route is not within your current active Ward assignment.' });
        }
        if (['maintenance', 'inactive'].includes(String(assignment.vehicle_status).toLowerCase())) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: 'This vehicle is already marked as unavailable.' });
        }
        const blockingEvent = await hasOpenBlockingServiceEvent(connection, assignmentId);
        if (blockingEvent) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                code: 'VEHICLE_SERVICE_EVENT_PENDING',
                message: 'A truck-full or vehicle-issue report for this assignment is already awaiting Inspector action.'
            });
        }
        const inspector = await getActiveInspectorRecipient(connection, assignment);
        if (!inspector) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: 'No active Inspector is assigned to this Ward. Contact the Assistant Commissioner.' });
        }

        const eventLabel = issueType === 'damaged' ? 'vehicle damaged' : 'engine stopped';
        const notificationMessage = `Driver ${driver.full_name} reports that vehicle ${assignment.vehicle_number || assignment.vehicle_id} has a ${eventLabel} issue in Ward ${assignment.ward_number ?? assignment.ward_id}. Route ${assignment.route_code || assignment.route_id} is paused. Details: ${details}. Please assign another available truck and driver to the remaining route stops.`;

        await connection.execute(
            `UPDATE route_assignments SET status = 'delayed' WHERE id = ?`,
            [assignmentId]
        );
        await connection.execute(
            `UPDATE routes SET status = 'delayed' WHERE id = ? AND status NOT IN ('completed', 'cancelled')`,
            [Number(assignment.route_id)]
        );
        await connection.execute(
            `UPDATE vehicles SET status = 'maintenance' WHERE id = ? AND status <> 'inactive'`,
            [Number(assignment.vehicle_id)]
        );
        await connection.execute(
            `INSERT INTO vehicle_service_events
                (assignment_id, route_id, vehicle_id, driver_id, reported_by_user_id,
                 inspector_user_id, event_type, details)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [assignmentId, Number(assignment.route_id), Number(assignment.vehicle_id),
             Number(driver.id), userId, Number(inspector.inspector_user_id),
             issueType === 'damaged' ? 'vehicle_damaged' : 'engine_off', details]
        );
        const [insertResult] = await connection.execute(
            `INSERT INTO notifications
                (recipient_user_id, title, message, notification_type, priority, related_route_id)
             VALUES (?, ?, ?, 'truck_issue_report', 'high', ?)`,
            [Number(inspector.inspector_user_id), `Vehicle issue — ${assignment.vehicle_number || `vehicle ${assignment.vehicle_id}`}`,
             notificationMessage, Number(assignment.route_id)]
        );

        const citizenNotice = await notifyCitizensOfServiceEvent(connection, {
            routeId: Number(assignment.route_id),
            eventType: issueType === 'damaged' ? 'vehicle_damaged' : 'engine_off',
            issueDetails: details
        });
        citizenNotificationsCreated = citizenNotice.created;
        citizenPushQueue = citizenNotice.pushQueue;

        await connection.commit();
        void dispatchCitizenPushQueue(citizenPushQueue);
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(201).json({
            success: true,
            message: `Vehicle issue reported to Inspector ${inspector.inspector_name || 'assigned to this Ward'}. The vehicle has been marked for maintenance and the route paused.`,
            notificationId: Number(insertResult.insertId),
            assignmentId,
            citizenNotificationsCreated
        });
    } catch (error) {
        try { await connection.rollback(); } catch {}
        return sendDatabaseError(res, 'Unable to report the vehicle issue.', error);
    } finally {
        connection.release();
    }
}


async function completeMyAssignment(req, res) {
    const assignmentId = validPositiveId(req.params.assignmentId);
    if (!assignmentId) return res.status(400).json({ success: false, message: "Invalid assignment ID." });

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const driver = await getLinkedDriver(Number(req.currentUser?.id));
        if (!driver || driver.driver_status === "inactive") {
            await connection.rollback();
            return res.status(403).json({ success: false, message: "An active Driver account is required." });
        }
        const assignment = await loadOwnedAssignment(connection, assignmentId, Number(driver.id));
        if (!assignment || !["assigned", "active", "delayed"].includes(assignment.assignment_status)) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: "An open assignment belonging to this Driver was not found." });
        }
        if (["completed", "cancelled"].includes(assignment.route_status)) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: "This route is already completed or cancelled." });
        }
        const [blockingEvents] = await connection.execute(
            `SELECT id FROM vehicle_service_events
             WHERE assignment_id = ? AND status = 'reported'
               AND event_type IN ('truck_full', 'vehicle_damaged', 'engine_off')
             LIMIT 1 FOR UPDATE`,
            [assignmentId]
        );
        if (blockingEvents.length) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                code: "VEHICLE_SERVICE_EVENT_PENDING",
                message: "This route cannot be completed while a truck-full or vehicle-issue report is awaiting Inspector action."
            });
        }
        const [pendingRows] = await connection.execute(
            `SELECT COUNT(*) AS total_count,
                    SUM(status IN ('pending', 'in_progress')) AS pending_count
             FROM route_stops WHERE route_id = ?`,
            [assignment.route_id]
        );
        if (Number(pendingRows[0]?.total_count || 0) === 0 || Number(pendingRows[0]?.pending_count || 0) > 0) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                code: "STOPS_REMAINING",
                message: "This route needs at least one stop, and every stop must be collected or skipped before completion."
            });
        }

        await connection.execute(
            `UPDATE route_assignments SET status = 'completed', completed_at = NOW() WHERE id = ?`,
            [assignmentId]
        );
        await connection.execute(`UPDATE routes SET status = 'completed' WHERE id = ?`, [assignment.route_id]);
        const [otherVehicleAssignments] = await connection.execute(
            `SELECT COUNT(*) AS open_count FROM route_assignments
             WHERE vehicle_id = ? AND unassigned_at IS NULL AND id <> ?
               AND status IN ('assigned', 'active', 'delayed')`,
            [assignment.vehicle_id, assignmentId]
        );
        if (Number(otherVehicleAssignments[0]?.open_count || 0) === 0) {
            await connection.execute(
                `UPDATE vehicles SET status = 'available' WHERE id = ? AND status NOT IN ('maintenance', 'inactive')`,
                [assignment.vehicle_id]
            );
        }
        const [otherOpen] = await connection.execute(
            `SELECT COUNT(*) AS open_count FROM route_assignments
             WHERE driver_id = ? AND unassigned_at IS NULL AND id <> ?
               AND status IN ('assigned', 'active', 'delayed')`,
            [driver.id, assignmentId]
        );
        if (Number(otherOpen[0]?.open_count || 0) === 0) {
            await connection.execute(`UPDATE drivers SET status = 'available' WHERE id = ? AND status <> 'inactive'`, [driver.id]);
        }
        await connection.commit();
        return res.json({ success: true, message: "Route completed.", assignmentId });
    } catch (error) {
        try { await connection.rollback(); } catch {}
        return sendDatabaseError(res, "Unable to complete this route.", error);
    } finally {
        connection.release();
    }
}


/**
 * POST /api/driver/location
 * Store a GPS update only for the authenticated Driver's currently active
 * assignment. Vehicle identity is derived from the database, never from the client.
 */
async function updateMyLocation(req, res) {
    const latitude = parseStrictNumber(req.body?.latitude);
    const longitude = parseStrictNumber(req.body?.longitude);
    const accuracy = parseStrictNumber(req.body?.accuracy);
    const headingValue = req.body?.heading;
    const speedValue = req.body?.speed;
    const announceStart = req.body?.announceStart === true;
    const assignmentId = validPositiveId(req.body?.assignmentId);
    const heading = headingValue === null || headingValue === undefined || headingValue === ""
        ? null
        : parseStrictNumber(headingValue);
    const speed = speedValue === null || speedValue === undefined || speedValue === ""
        ? null
        : parseStrictNumber(speedValue);

    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
        !assignmentId || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
        !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 1000 ||
        (heading !== null && (!Number.isFinite(heading) || heading < 0 || heading > 360)) ||
        (speed !== null && (!Number.isFinite(speed) || speed < 0 || speed > 100))) {
        return res.status(400).json({ success: false, code: "LOCATION_INVALID", message: "Location data is invalid or GPS accuracy is outside the accepted range." });
    }

    const userId = Number(req.currentUser?.id);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        return res.status(401).json({ success: false, message: "Authentication required." });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const driver = await getLinkedDriver(userId);
        if (!driver || driver.driver_status === "inactive" || !driver.assigned_ward_id) {
            await connection.rollback();
            return res.status(403).json({ success: false, message: "An active linked Driver Registry record is required." });
        }

        const [owned] = await connection.execute(
            `SELECT
                ra.id,
                ra.route_id,
                ra.vehicle_id,
                ra.status AS assignment_status,
                r.status AS route_status,
                r.approval_status,
                r.ward_id,
                r.zone_id,
                r.division_id,
                r.route_code,
                r.route_name,
                v.status AS vehicle_status,
                v.vehicle_number,
                w.ward_number,
                w.ward_name,
                w.status AS ward_status,
                w.zone_id AS ward_zone_id,
                w.division_id AS ward_division_id,
                z.status AS zone_status,
                division_record.status AS division_status
             FROM route_assignments ra
             INNER JOIN routes r ON r.id = ra.route_id
             INNER JOIN vehicles v ON v.id = ra.vehicle_id
             LEFT JOIN wards w ON w.id = r.ward_id
             LEFT JOIN zones z ON z.id = r.zone_id
             LEFT JOIN divisions AS division_record
                ON division_record.id = COALESCE(r.division_id, w.division_id)
             WHERE ra.id = ?
               AND ra.driver_id = ?
               AND ra.unassigned_at IS NULL
             LIMIT 1 FOR UPDATE`,
            [assignmentId, driver.id]
        );
        const assignment = owned[0];
        if (!assignment) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: "Active assignment not found for this Driver." });
        }
        if (!( ["active", "delayed"].includes(assignment.assignment_status)) ||
            ["cancelled", "completed"].includes(assignment.route_status) ||
            assignment.approval_status === "rejected" ||
            ["maintenance", "inactive"].includes(assignment.vehicle_status)) {
            await connection.rollback();
            return res.status(409).json({ success: false, message: "Location updates are accepted only for an active, valid route assignment." });
        }

        await connection.execute(
            `UPDATE vehicles
             SET current_latitude = ?,
                 current_longitude = ?,
                 current_location_accuracy_meters = ?,
                 current_location_heading_degrees = ?,
                 current_location_speed_mps = ?,
                 last_location_at = NOW()
             WHERE id = ?`,
            [latitude, longitude, accuracy, heading, speed, assignment.vehicle_id]
        );

        // A reported delay is resolved when the assigned Driver resumes and
        // the server receives a valid live GPS fix, not merely when the UI
        // starts a tracking session. Breakdown/full events require reassignment.
        await connection.execute(
            `UPDATE vehicle_service_events
             SET status = 'resolved', resolved_at = NOW()
             WHERE route_id = ?
               AND vehicle_id = ?
               AND event_type = 'route_delay'
               AND status = 'reported'`,
            [Number(assignment.route_id), Number(assignment.vehicle_id)]
        );

        let citizenNotificationsCreated = 0;
        const citizenPushQueue = [];
        if (announceStart) {
            citizenNotificationsCreated = await notifyNearbyCitizensOnGpsResume(
                connection,
                assignment,
                driver,
                { latitude, longitude },
                citizenPushQueue
            );
        }

        await connection.commit();
        // Push delivery must happen after commit: never alert a Citizen about a
        // notification that could still be rolled back. Push errors must not
        // cause a valid GPS upload to fail.
        for (const queued of citizenPushQueue) {
            void sendCitizenPush(queued.userId, queued.notification).catch(error => {
                console.warn("Citizen Web Push dispatch failed:", error?.code || "push_error");
            });
        }
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
        return res.json({
            success: true,
            message: "GPS location received.",
            assignmentId,
            citizenNotificationsCreated,
            gpsStartAnnouncementProcessed: announceStart,
            location: { latitude, longitude, accuracy, heading, speed, receivedAt: new Date().toISOString() }
        });
    } catch (error) {
        try { await connection.rollback(); } catch {}
        return sendDatabaseError(res, "Unable to save the Driver location.", error);
    } finally {
        connection.release();
    }
}

/**
 * GET /api/driver/notifications
 * Returns notifications for the currently authenticated Driver only.
 */
async function getMyNotifications(req, res) {
    try {
        const userId = Number(req.currentUser?.id);
        if (!Number.isSafeInteger(userId) || userId <= 0) {
            return res.status(401).json({ success: false, message: "Sign in as a Driver to view notifications." });
        }

        const [rows] = await db.execute(
            `SELECT n.id, n.title, n.message, n.notification_type,
                    n.priority, n.is_read, n.created_at, n.read_at,
                    r.route_code
             FROM notifications n
             LEFT JOIN routes r ON r.id = n.related_route_id
             WHERE n.recipient_user_id = ?
             ORDER BY n.created_at DESC, n.id DESC
             LIMIT 30`,
            [userId]
        );

        return res.json({
            success: true,
            notifications: rows.map(row => {
                const createdAt = row.created_at ? new Date(row.created_at) : null;
                const readAt = row.read_at ? new Date(row.read_at) : null;
                return {
                    id: Number(row.id),
                    title: row.title,
                    message: row.message,
                    type: row.notification_type,
                    priority: row.priority,
                    isRead: Boolean(row.is_read),
                    createdAt: createdAt && Number.isFinite(createdAt.getTime()) ? createdAt.toISOString() : null,
                    readAt: readAt && Number.isFinite(readAt.getTime()) ? readAt.toISOString() : null,
                    relatedRouteCode: row.route_code || null
                };
            })
        });
    } catch (error) {
        return sendDatabaseError(res, "Unable to load Driver notifications.", error);
    }
}

/** POST /api/driver/notifications/read — marks only this Driver's notices read. */
async function markMyNotificationsRead(req, res) {
    try {
        const userId = Number(req.currentUser?.id);
        if (!Number.isSafeInteger(userId) || userId <= 0) {
            return res.status(401).json({ success: false, message: "Sign in as a Driver to update notifications." });
        }

        await db.execute(
            `UPDATE notifications
             SET is_read = TRUE,
                 read_at = COALESCE(read_at, NOW())
             WHERE recipient_user_id = ?
               AND is_read = FALSE`,
            [userId]
        );

        return res.json({ success: true, message: "Your notifications have been marked as read." });
    } catch (error) {
        return sendDatabaseError(res, "Unable to update Driver notifications.", error);
    }
}


module.exports = {
    getMyDriver,
    getMyAssignments,
    startMyAssignment,
    updateMyStop,
    reportMyAssignmentDelay,
    reportMyTruckFull,
    reportMyTruckIssue,
    completeMyAssignment,
    updateMyLocation,
    getMyNotifications,
    markMyNotificationsRead
};
