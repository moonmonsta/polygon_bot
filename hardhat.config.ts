import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";

dotenv.config();

const forkUrl = process.env.FORK === "true" ? process.env.RPC_URL : undefined;

const config: HardhatUserConfig = {
  solidity: "0.8.20",
  networks: {
    hardhat: {
      ...(forkUrl ? { forking: { url: forkUrl } } : {}),
      chains: {
        137: {
          hardforkHistory: {
            london: 0,
            merge: 0,
            shanghai: 0
          }
        }
      }
    },
    polygon: {
      url: process.env.RPC_URL || "https://polygon-bor-rpc.publicnode.com",
      accounts: process.env.PRIVATE_KEY ? [process.env.PRIVATE_KEY] : [],
    }
  }
};

export default config;
