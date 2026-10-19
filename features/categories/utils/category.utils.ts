import {
  categories,
} from '../data';

import {
  Category,
} from '../types/category.types';

// =========================
// CATEGORY
// =========================

export function getCategoryById(
  categoryId: string,
): Category | undefined {

  return categories.find(

    category =>
      category.id === categoryId,

  );

}