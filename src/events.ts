import { parseAbi, type Address } from "viem";

/** MOPSY V2 on Elysium (chain 99901), and the Uniswap v4 PoolManager its pools live in. */
export const CHAIN_ID = 99901;
export const ADDRESSES = {
  factory: "0xfB8DE533F6cc442803ff9C37187fc03cB15e07FF",
  bondingCurve: "0x82Dfaf0230C7519cC3E956A77B1E43a252F35Af6",
  vestingVault: "0x8B13421b6312C43Ba018fddFc3f0e779CA5Fc751",
  poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1",
} as const satisfies Record<string, Address>;

/** The MOPSY hook was created in this block; the factory, curve and vault in the next one. Nothing older matters. */
export const START_BLOCK = 18_384_260n;

/** The events indexed, exactly as the source-verified contracts declare them. */
export const coreEvents = parseAbi([
  "event Launched(uint256 indexed id, address indexed token, address indexed creator, address quote, bytes32 poolId, uint256 positionId, uint256 totalSupply, uint256 liquidityTokens, int24 startTick, bool pureFair)",
  "event InitialBuy(uint256 indexed launchId, address indexed creator, uint256 quoteIn, uint256 tokensOut, uint256 locked, uint256 scheduleId, uint64 lockUntil)",
  "event BondingGraduated(uint256 indexed id, uint256 positionId, uint128 liquidity, uint256 tokens, uint256 quote)",
  "event Opened(address indexed token, uint256 indexed launchId, uint256 supply, uint256 startMcap, (uint256 q0, uint256 t0, uint256 tGrad) curve)",
  "event Trade(address indexed token, address indexed trader, bool isBuy, uint256 quote, uint256 tokens, uint256 fee, uint256 q, uint256 t)",
  "event GraduationPending(address indexed token, bytes reason)",
  "event Graduated(address indexed token, uint256 indexed launchId, uint256 tokens, uint256 quote)",
  "event ScheduleCreated(uint256 indexed id, address indexed token, address indexed beneficiary, uint256 total, uint64 cliff, uint64 end)",
  "event Released(uint256 indexed id, address indexed beneficiary, uint256 amount)",
]);

/** The standalone TokenLocker on Elysium, deployed in block 23,535,503 (source-verified). Indexing it is opt-in. */
export const TOKEN_LOCKER_MAINNET = { address: "0x4189914ddb43e4C8377742aBF400ff7F2818C321", startBlock: 23_535_503n } as const;

/** TokenLocker events, indexed only when a locker is configured (TOKEN_LOCKER). LockCreated comes from the locker;
 *  Claimed and Forwarded from each lock's own contract. */
export const lockerEvents = parseAbi([
  "event LockCreated(uint256 indexed id, address indexed token, address indexed beneficiary, address lock, address creator, uint256 amount, uint40 start, uint40 cliff, uint40 end)",
]);
export const lockEvents = parseAbi([
  "event Claimed(address indexed beneficiary, uint256 amount)",
  "event Forwarded(address indexed asset, address indexed beneficiary, uint256 amount)",
]);

/** MOPSY V3 (launches quoted in MOPSY) is not deployed yet: there is no mainnet factory. Indexing it is opt-in
 *  (V3_FACTORY); its curve and vault are read from the factory. They emit the same events as V2's (coreEvents), and
 *  V3 pools live in the same PoolManager, so their swaps are matched by pool id like V2's. */
export const factoryV3Getters = parseAbi(["function bonding() view returns (address)", "function vault() view returns (address)"]);

export const swapEvent = parseAbi([
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
]);
