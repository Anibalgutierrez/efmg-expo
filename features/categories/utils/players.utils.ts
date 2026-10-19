import {
  allPlayers,
} from '../data';

import {
  Player,
  Position,
} from '../types/player.types';

// =========================
// PLAYERS
// =========================

export function getPlayersByCategory(
  categoryId: string,
): Player[] {

  return allPlayers.filter(

    player =>
      player.categoryId === categoryId,

  );

}

// =========================
// COUNT
// =========================

export function getPlayersCount(
  categoryId: string,
): number {

  return getPlayersByCategory(
    categoryId,
  ).length;

}

// =========================
// POSITIONS
// =========================

export function getPlayersByPosition(
  categoryId: string,
  position: Position,
): Player[] {

  return getPlayersByCategory(
    categoryId,
  ).filter(

    player =>
      player.mainPosition === position,

  );

}

// =========================
// SORT
// =========================

export function getSortedPlayersByCategory(
  categoryId: string,
): Player[] {

  return [...getPlayersByCategory(
    categoryId,
  )].sort(

    (a, b) =>

      (a.number ?? 999) -
      (b.number ?? 999),

  );

}