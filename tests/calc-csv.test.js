const test = require("node:test");
const assert = require("node:assert/strict");
const engine = import("../calc/engine/xlsx-csv-io.js");

test("Calc detects separators across embedded line breaks and escaped quotes", async () => {
  const {parseCsv} = await engine;
  const sheet = parseCsv('Tên;Ghi chú\r\nĐất;"dòng 1\r\n1,2,3,4,5,6,7,8 ""x"""\r\n');
  assert.equal(sheet.delimiter,";");
  assert.equal(sheet.rows,2);
  assert.equal(sheet.cells.B2,'dòng 1\r\n1,2,3,4,5,6,7,8 "x"');
});

test("Calc rejects a truncated quoted cell and retains legitimate zeroes", async () => {
  const {parseCsv,serializeCsv} = await engine;
  assert.throws(()=>parseCsv('a,b\n1,"unfinished'),SyntaxError);
  for(const delimiter of [",",";","\t"]) {
    const cells={A1:"0",B1:'Tên "Đất"',B2:"dòng 1\ndòng 2"};
    assert.deepEqual({...parseCsv(serializeCsv(cells,null,{delimiter})).cells},cells);
  }
});
