// flatmap-and-map-default
const suites = [{ cases: [{ name: "c" }] }];
for (const c of suites.flatMap((s) => (s.cases && s.cases.map((x) => x)) || [])) {
  test(c.name, () => { expect(c).toBeTruthy(); });
}
