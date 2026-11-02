"use strict";

/**
 * Resolve the geographic point shown for a Citizen complaint.
 *
 * Prefer coordinates recorded specifically on the complaint. If that pair is
 * missing or invalid, fall back to the saved residential pin on the Citizen's
 * user profile. Coordinate pairs are validated together so latitude from one
 * source is never combined with longitude from another source.
 */
function isValidCoordinatePair(latitude, longitude) {
    if (
        latitude === null || latitude === undefined || latitude === "" ||
        longitude === null || longitude === undefined || longitude === ""
    ) {
        return false;
    }

    const lat = Number(latitude);
    const lng = Number(longitude);

    return Number.isFinite(lat) && lat >= -90 && lat <= 90 &&
        Number.isFinite(lng) && lng >= -180 && lng <= 180;
}

function resolveComplaintMapLocation(row = {}) {
    if (isValidCoordinatePair(
        row.complaintLatitude,
        row.complaintLongitude
    )) {
        return {
            latitude: Number(row.complaintLatitude),
            longitude: Number(row.complaintLongitude),
            source: "complaint_location"
        };
    }

    if (isValidCoordinatePair(
        row.citizenAddressLatitude,
        row.citizenAddressLongitude
    )) {
        return {
            latitude: Number(row.citizenAddressLatitude),
            longitude: Number(row.citizenAddressLongitude),
            source: "citizen_profile"
        };
    }

    return null;
}

module.exports = {
    isValidCoordinatePair,
    resolveComplaintMapLocation
};
