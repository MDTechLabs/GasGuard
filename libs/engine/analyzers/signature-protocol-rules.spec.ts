import { analyzeSignatureSecurity } from "./signature-security";

const ruleIds = (source: string) =>
  analyzeSignatureSecurity(source, ["eoa", "contract"]).findings.map((finding) => finding.ruleId);

describe("protocol-aware signature and ordering checks", () => {
  it("flags nonce mappings shared by independent signature flows", () => {
    const source = `pragma solidity ^0.8.20; contract C { mapping(address=>uint) nonces; function permit(address a, bytes memory s) external { require(ecrecover(bytes32(0),0,0,0)==a); nonces[a]++; } function authorize(address a, bytes memory s) external { require(ecrecover(bytes32(0),0,0,0)==a); nonces[a]++; } }`;
    expect(ruleIds(source)).toContain("sol-033");
  });
  it("flags typed permit domains without a contract binding", () => {
    const source = `pragma solidity ^0.8.20; contract C { bytes32 DOMAIN_SEPARATOR; function permit(address a, bytes32 h) external { bytes32 d = DOMAIN_SEPARATOR; address x = ecrecover(h, 27, 0, 0); require(x == a); } }`;
    expect(ruleIds(source)).toContain("sol-032");
  });
  it("flags ERC-1271 paths without a magic-value comparison", () => {
    const source = `pragma solidity ^0.8.20; contract C { function permit(address signer, bytes memory sig) external { IERC1271(signer).isValidSignature(bytes32(0), sig); } }`;
    expect(ruleIds(source)).toContain("sol-031");
  });
  it("flags state effects preceding an expiry guard", () => {
    const source = `pragma solidity ^0.8.20; contract C { mapping(address=>uint) n; function claim(address a, uint deadline) external { n[a] = 1; require(block.timestamp <= deadline); } }`;
    expect(ruleIds(source)).toContain("sol-034");
  });
  it("does not report a correctly ordered deadline guard", () => {
    const source = `pragma solidity ^0.8.20; contract C { mapping(address=>uint) n; function claim(address a, uint deadline) external { require(block.timestamp <= deadline); n[a] = 1; } }`;
    expect(ruleIds(source)).not.toContain("sol-034");
  });
});
