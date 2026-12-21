// Array.from of a zero-length object
const rows = [{ name: "a" }];
for (const i of Array.from({ length: 0 })) {
  test(`row ${i}`, () => { expect(i).toBeTruthy(); });
}
