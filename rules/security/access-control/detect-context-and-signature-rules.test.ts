import { describe, expect, it } from "vitest";
import {
  detectForwarderContext,
  detectMissingChainId,
  detectMsgSenderOverride,
  detectUnsafeTimestampDeadline,
} from "./detect-context-and-signature-rules";

describe("protocol-aware detectors", () => {
  it("reports nested calls without forwarded sender (#1486)", () => {
    const code = `pragma solidity ^0.8.0;
      contract C {
        function f(address to) external {
          _msgSender();
          to.call("");
        }
      }`;
    expect(detectForwarderContext(code).detected).toBe(true);
  });

  it("reports broken _msgSender override (#1487)", () => {
    const code = `pragma solidity ^0.8.0;
      contract C {
        function _msgSender() internal view override returns (address) {
          return msg.sender;
        }
      }`;
    expect(detectMsgSenderOverride(code).detected).toBe(true);
  });

  it("reports signature verification without chain id (#1488)", () => {
    const code = `pragma solidity ^0.8.0;
      contract C {
        function f(bytes calldata s) external {
          address a = ECDSA.recover(keccak256(s), s);
        }
      }`;
    expect(detectMissingChainId(code).detected).toBe(true);
  });

  it("reports timestamp deadlines without tolerance (#1489)", () => {
    const code = `pragma solidity ^0.8.0;
      contract C {
        uint public auctionEnd;
        function f() external {
          require(block.timestamp < auctionEnd, "ended");
        }
      }`;
    expect(detectUnsafeTimestampDeadline(code).detected).toBe(true);
  });
});
