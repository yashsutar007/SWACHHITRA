"use strict";

const { sendCitizenPush } = require("./citizenWebPush");

const CITIZEN_ROUTE_STOP_RADIUS_METERS = 750;
const MAX_GPS_AGE_MS = 15 * 60 * 1000;
const ROAD_DISTANCE_FACTOR = 1.4;
const URBAN_PLANNING_SPEED_KMH = 20;

function parseCoordinate(value, min, max) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= min && number <= max ? number : null;
}

function validCoordinatePair(latitude, longitude) {
    return parseCoordinate(latitude, -90, 90) !== null &&
        parseCoordinate(longitude, -180, 180) !== null;
}

function gpsDistanceMeters(lat1, lon1, lat2, lon2) {
    if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return Infinity;
    const radians = value => value * Math.PI / 180;
    const phi1 = radians(lat1);
    const phi2 = radians(lat2);
    const deltaPhi = radians(lat2 - lat1);
    const deltaLambda = radians(lon2 - lon1);
    const a = Math.sin(deltaPhi / 2) ** 2 +
        Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function toTimestamp(value) {
    if (value instanceof Date) return value.getTime();
    if (value === null || value === undefined || value === "") return Number.NaN;
    const timestamp = Date.parse(String(value));
    return Number.isFinite(timestamp) ? timestamp : Number.NaN;
}

/**
 * Returns an approximate ETA only from a valid, fresh GPS position.
 * No number is fabricated when the replacement vehicle has no recent GPS.
 */
function estimateEtaMinutesFromFreshGps(origin, destination, now = Date.now()) {
    if (!origin || !destination ||
        !validCoordinatePair(origin.latitude, origin.longitude) ||
        !validCoordinatePair(destination.latitude, destination.longitude)) return null;

    const lastLocationTimestamp = toTimestamp(origin.lastLocationAt);
    const age = now - lastLocationTimestamp;
    if (!Number.isFinite(age) || age < -2 * 60 * 1000 || age > MAX_GPS_AGE_MS) return null;

    const distanceMeters = gpsDistanceMeters(
        Number(origin.latitude), Number(origin.longitude),
        Number(destination.latitude), Number(destination.longitude)
    );
    if (!Number.isFinite(distanceMeters)) return null;

    const roadAdjustedKm = (distanceMeters / 1000) * ROAD_DISTANCE_FACTOR;
    return Math.max(1, Math.min(180, Math.ceil((roadAdjustedKm / URBAN_PLANNING_SPEED_KMH) * 60)));
}

function eventLabel(eventType) {
    const labels = {
        truck_full: "the previous truck was full",
        vehicle_damaged: "the previous truck was damaged",
        engine_off: "the previous truck's engine stopped",
        route_delay: "the previous collection vehicle was delayed"
    };
    return labels[String(eventType || "").toLowerCase()] || "a vehicle service issue was reported";
}

function sanitizeCitizenDetails(value, maxLength = 180) {
    return String(value || "")
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/[<>]/g, " ")
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[contact details removed]")
        .replace(/\+?\d[\d\s().-]{7,}\d/g, "[contact details removed]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength);
}

async function getEligibleRouteCitizens(connection, routeId) {
    const [routeRows] = await connection.execute(
        `SELECT r.id AS route_id, r.route_code, r.route_name,
                r.ward_id, r.zone_id, r.division_id,
                w.ward_number, w.ward_name,
                w.zone_id AS ward_zone_id,
                w.division_id AS ward_division_id,
                w.status AS ward_status,
                z.status AS zone_status,
                divs.status AS division_status
         FROM routes r
         INNER JOIN wards w ON w.id = r.ward_id
         INNER JOIN zones z ON z.id = r.zone_id
         INNER JOIN divisions divs ON divs.id = r.division_id
         WHERE r.id = ?
         LIMIT 1`,
        [Number(routeId)]
    );
    const route = routeRows[0];
    if (!route || route.ward_status !== "active" || route.zone_status !== "active" ||
        route.division_status !== "active" || Number(route.ward_zone_id) !== Number(route.zone_id) ||
        Number(route.ward_division_id) !== Number(route.division_id)) {
        return { route: null, stops: [], citizens: [] };
    }

    const [stopRows] = await connection.execute(
        `SELECT id, stop_order, latitude, longitude
         FROM route_stops
         WHERE route_id = ?
           AND status IN ('pending', 'in_progress')
           AND latitude IS NOT NULL
           AND longitude IS NOT NULL
         ORDER BY stop_order ASC`,
        [Number(routeId)]
    );
    const stops = stopRows.map(row => ({
        id: Number(row.id),
        order: Number(row.stop_order),
        latitude: parseCoordinate(row.latitude, -90, 90),
        longitude: parseCoordinate(row.longitude, -180, 180)
    })).filter(stop => stop.latitude !== null && stop.longitude !== null);
    if (!stops.length) return { route, stops: [], citizens: [] };

    const [citizenRows] = await connection.execute(
        `SELECT DISTINCT u.id AS user_id,
                p.address_latitude, p.address_longitude
         FROM users u
         INNER JOIN user_profiles p ON p.user_id = u.id
         INNER JOIN wards resident_ward
            ON resident_ward.id = p.ward_id
           AND resident_ward.zone_id = p.zone_id
           AND resident_ward.division_id = p.division_id
           AND resident_ward.status = 'active'
         INNER JOIN zones resident_zone
            ON resident_zone.id = resident_ward.zone_id
           AND resident_zone.status = 'active'
         INNER JOIN divisions resident_division
            ON resident_division.id = resident_ward.division_id
           AND resident_division.status = 'active'
         WHERE u.role = 'citizen'
           AND u.status = 'active'
           AND p.ward_id = ?
           AND p.zone_id = ?
           AND p.division_id = ?
           AND p.address_latitude IS NOT NULL
           AND p.address_longitude IS NOT NULL
         ORDER BY u.id`,
        [Number(route.ward_id), Number(route.zone_id), Number(route.division_id)]
    );

    return { route, stops, citizens: citizenRows };
}

function nearestStopForCitizen(citizen, stops) {
    const latitude = parseCoordinate(citizen.address_latitude, -90, 90);
    const longitude = parseCoordinate(citizen.address_longitude, -180, 180);
    if (latitude === null || longitude === null) return null;

    let nearest = null;
    let distance = Infinity;
    for (const stop of stops) {
        const candidate = gpsDistanceMeters(latitude, longitude, stop.latitude, stop.longitude);
        if (candidate < distance) {
            distance = candidate;
            nearest = stop;
        }
    }
    if (!nearest || distance > CITIZEN_ROUTE_STOP_RADIUS_METERS) return null;
    return { stop: nearest, distanceMeters: distance };
}

async function insertCitizenRouteNotifications(connection, {
    routeId,
    notificationType,
    title,
    priority = "high",
    messageForCitizen,
    etaOrigin = null
}) {
    const context = await getEligibleRouteCitizens(connection, routeId);
    if (!context.route || !context.stops.length || !context.citizens.length) {
        return { created: 0, pushQueue: [] };
    }

    const routeLabel = context.route.route_code || context.route.route_name || `Route ${routeId}`;
    const wardLabel = `Ward ${context.route.ward_number ?? context.route.ward_id}${context.route.ward_name ? ` — ${context.route.ward_name}` : ""}`;
    const pushQueue = [];
    let created = 0;

    for (const citizen of context.citizens) {
        const userId = Number(citizen.user_id);
        if (!Number.isSafeInteger(userId) || userId <= 0) continue;
        const nearest = nearestStopForCitizen(citizen, context.stops);
        if (!nearest) continue;

        const etaMinutes = etaOrigin
            ? estimateEtaMinutesFromFreshGps(etaOrigin, nearest.stop)
            : null;
        const message = String(messageForCitizen({
            route: context.route,
            routeLabel,
            wardLabel,
            etaMinutes,
            nearestStopOrder: nearest.stop.order
        })).slice(0, 1200);

        const [insertResult] = await connection.execute(
            `INSERT INTO notifications
                (recipient_user_id, title, message, notification_type, priority, related_route_id)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [userId, String(title).slice(0, 150), message, String(notificationType), priority, Number(routeId)]
        );
        pushQueue.push({
            userId,
            notification: {
                id: Number(insertResult.insertId),
                title: String(title).slice(0, 150),
                message,
                type: String(notificationType)
            }
        });
        created += 1;
    }

    return { created, pushQueue };
}

async function notifyCitizensOfServiceEvent(connection, {
    routeId,
    eventType,
    delayMinutes = null,
    issueDetails = ""
}) {
    const type = String(eventType || "").toLowerCase();
    let title;
    let message;
    let notificationType;

    if (type === "truck_full") {
        title = "Collection truck full — service update";
        notificationType = "truck_full_citizen";
        message = "The collection truck assigned to your area is full and will not continue its remaining collection stops. The Inspector has been notified and is reviewing the remaining route. We will send another update only after a replacement truck is assigned.";
    } else if (type === "vehicle_damaged" || type === "engine_off") {
        title = "Collection vehicle issue — service update";
        notificationType = "truck_issue_citizen";
        message = type === "vehicle_damaged"
            ? "The collection truck assigned to your area has been reported damaged and will not continue its remaining collection stops. The Inspector has been notified. We will send another update only after a replacement truck is assigned."
            : "The engine of the collection truck assigned to your area has stopped, so it will not continue its remaining collection stops. The Inspector has been notified. We will send another update only after a replacement truck is assigned.";
    } else if (type === "route_delay") {
        title = "Collection route delayed";
        notificationType = "route_delay_citizen";
        const minutes = Number(delayMinutes);
        message = `The collection truck serving your area is delayed by approximately ${Number.isInteger(minutes) && minutes > 0 ? minutes : "an unknown number of"} ${Number.isInteger(minutes) && minutes > 0 ? "minutes" : "minutes"}. The reason has been shared with the Inspector. Actual arrival may change with road and operating conditions.`;
    } else {
        throw new Error("Unsupported vehicle service event type.");
    }

    const safeDetails = sanitizeCitizenDetails(issueDetails, 180);
    const result = await insertCitizenRouteNotifications(connection, {
        routeId,
        notificationType,
        title,
        priority: "high",
        messageForCitizen: () => safeDetails
            ? `${message} Driver-reported reason: ${safeDetails}`
            : message
    });
    return result;
}

async function notifyCitizensOfReplacementTruck(connection, {
    routeId,
    eventRows,
    replacementVehicle
}) {
    const eventTypes = [...new Set((eventRows || []).map(row => String(row.event_type || "").toLowerCase()))];
    if (!eventTypes.length) return { created: 0, pushQueue: [] };

    const eventSummary = eventTypes.map(eventLabel).join(" and ");
    const vehicleLabel = replacementVehicle?.registration_number
        ? `${replacementVehicle.vehicle_number} (${replacementVehicle.registration_number})`
        : (replacementVehicle?.vehicle_number || "the replacement vehicle");

    return insertCitizenRouteNotifications(connection, {
        routeId,
        notificationType: "replacement_truck_assigned",
        title: "Replacement collection truck assigned",
        priority: "high",
        etaOrigin: replacementVehicle ? {
            latitude: replacementVehicle.current_latitude,
            longitude: replacementVehicle.current_longitude,
            lastLocationAt: replacementVehicle.last_location_at
        } : null,
        messageForCitizen: ({ etaMinutes, wardLabel }) => {
            if (etaMinutes !== null) {
                return `The previous truck serving ${wardLabel} was affected because ${eventSummary} and will not complete the remaining collection stops. Replacement truck ${vehicleLabel} has now been assigned to the same route. It is estimated to reach the collection point serving your area within approximately ${etaMinutes} minutes. This is an approximate GPS-distance estimate, not a traffic-aware arrival guarantee.`;
            }
            return `The previous truck serving ${wardLabel} was affected because ${eventSummary} and will not complete the remaining collection stops. Replacement truck ${vehicleLabel} has now been assigned to the same route. Its arrival time will be shared after the replacement driver starts live GPS sharing and a fresh location is available.`;
        }
    });
}

async function dispatchCitizenPushQueue(pushQueue) {
    const queue = Array.isArray(pushQueue) ? pushQueue : [];
    await Promise.allSettled(queue.map(async item => {
        try {
            await sendCitizenPush(item.userId, item.notification);
        } catch (error) {
            // The database notification is already committed. Push failure must
            // not turn a successful Driver/Inspector operation into an error.
            console.warn("Citizen Web Push dispatch failed:", error?.code || "push_error");
        }
    }));
}

module.exports = {
    CITIZEN_ROUTE_STOP_RADIUS_METERS,
    validCoordinatePair,
    gpsDistanceMeters,
    estimateEtaMinutesFromFreshGps,
    eventLabel,
    sanitizeCitizenDetails,
    notifyCitizensOfServiceEvent,
    notifyCitizensOfReplacementTruck,
    dispatchCitizenPushQueue
};
