
'use strict';

function allocatePicks(requiredQty, shelves) {
    if (!Number.isSafeInteger(requiredQty) || requiredQty <= 0) {
        throw new Error('Required quantity must be a positive whole number.');
    }

    if (!Array.isArray(shelves)) {
        throw new Error('Shelves must be provided as an array.');
    }

    const validShelves = shelves.map(shelf => {
        if (
            !shelf ||
            typeof shelf.locationId !== 'string' ||
            !shelf.locationId.trim() ||
            !Number.isSafeInteger(shelf.quantity) ||
            shelf.quantity < 0
        ) {
            throw new Error('Each shelf needs a locationId and a non-negative whole-number quantity.');
        }

        return {
            locationId: shelf.locationId,
            quantity: shelf.quantity
        };
    });

    // Pick from shelves with the most Sellable stock first.
    validShelves.sort((a, b) => b.quantity - a.quantity);

    const totalAvailable = validShelves.reduce(
        (total, shelf) => total + shelf.quantity,
        0
    );

    if (requiredQty > totalAvailable) {
        throw new Error(
            `Only ${totalAvailable} unit(s) available to reserve.`
        );
    }

    let remaining = requiredQty;
    const picks = [];

    for (const shelf of validShelves) {
        if (remaining === 0) break;
        if (shelf.quantity === 0) continue;

        const pickedQty = Math.min(remaining, shelf.quantity);

        picks.push({
            locationId: shelf.locationId,
            qty: pickedQty
        });

        remaining -= pickedQty;
    }

    return picks;
}

module.exports = { allocatePicks };
