import { analyzeSignatureSecurity } from "./signature-security";

const ids = (source: string) => analyzeSignatureSecurity(source, ["eoa", "contract"]).findings.map((finding) => finding.ruleId);

describe("protocol boundary authorization rules", () => {
  it("flags tx.origin authorization followed by an external call", () => {
    const source = `pragma solidity ^0.8.20; contract C { function withdraw(address payable to) external { require(tx.origin == owner); to.call(""); } address owner; }`;
    expect(ids(source)).toContain("sol-039");
  });
  it("flags public library state entry points", () => {
    const source = `pragma solidity ^0.8.20; library L { uint public count; function set(uint x) public { require(msg.sender != address(0)); count = x; } }`;
    expect(ids(source)).toContain("sol-040");
  });
  it("flags callbacks without a visible trusted caller check", () => {
    const source = `pragma solidity ^0.8.20; contract C { function tokensReceived(address, address, uint) external { require(msg.sender != address(0)); } }`;
    expect(ids(source)).toContain("sol-041");
  });
  it("flags a signature flow that reads but does not consume a shared nonce", () => {
    const source = `pragma solidity ^0.8.20; contract C { mapping(address=>uint) nonces; function verify(address a, bytes memory s) external view { uint n = nonces[a]; require(ecrecover(bytes32(n), 27, 0, 0) == a); } function execute(address a) external { nonces[a]++; } }`;
    expect(ids(source)).toContain("sol-038");
  });
});
