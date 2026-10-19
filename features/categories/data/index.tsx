import { categories } from "./categories";

import { players as cat2015Players } from "./cat2015/players";
import { players as cat2014Players } from "./cat2014/players";
import { players as cat2013Players } from "./cat2013/players";
import { players as cat2016Players } from "./cat2016/players";
import { players as cat2017Players } from "./cat2017/players";

export { categories };

export const allPlayers = [
  ...cat2013Players,
  ...cat2014Players,
  ...cat2015Players,
  ...cat2016Players,
  ...cat2017Players,
];
