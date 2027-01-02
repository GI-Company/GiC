
export type Reading = { time:number|null; value:number; channel:string; unit:string; index:number };
export type InstrumentImport = { format:'CSV'|'JSONL'; readings:Reading[]; rejected:number; rejectionExamples: { record: number; reason: string }[]; channels:string[]; units:string[]; epistemic_state:'UNKNOWN' };
const keys=['value','reading','intensity','signal','voltage','measurement'];
const timeKeys=['time','elapsed_seconds','elapsed','timestamp_seconds','t'];
const labelGroups = [['channel','sensor'],['unit','units']];
const labelKeys = labelGroups.flat();
const columnGroups=[keys,timeKeys,...labelGroups];
const instrumentColumns=new Set(columnGroups.flat());
function numeric(row:Record<string,unknown>, names:string[]):number|null {
 for (const key of names) {
  const field = row[key];
  if (typeof field === 'number' && Number.isFinite(field)) return field;
  if (typeof field !== 'string' || !field.trim()) continue;
  const value = Number(field);
  if (!Number.isFinite(value)) continue;
  // Reject underflow without rejecting signed zero or digits in its exponent.
  if (value === 0 && /[1-9]/.test(field.split(/[eE]/, 1)[0])) return null;
  return value;
 }
 return null;
}
// A physical line inside a quoted field is data, even if it resembles a reading.
// Yield null for a malformed record so its continuation cannot become a new sample.
function* csvRecords(text: string): Generator<string[] | null> {
 let fields: string[] = [];
 let field = '', quoted = false, closed = false, invalid = false;
 for (let i = 0; i <= text.length; i++) {
  const c = text[i];
  if (i === text.length || (!quoted && (c === '\n' || c === '\r'))) {
   if (fields.length || field.trim() || closed || quoted || invalid) {
    fields.push(field.trim());
    yield quoted || invalid ? null : fields;
   }
   if (c === '\r' && text[i+1] === '\n') i++;
   fields = [];
   field = '';
   closed = invalid = false;
  } else if (quoted) {
   if (c !== '"') field += c;
   else if (text[i+1] === '"') { field += '"'; i++; }
   else { quoted = false; closed = true; }
  } else if (c === ',') {
   fields.push(field.trim());
   field = '';
   closed = false;
  } else if (closed) {
   if (c.trim()) invalid = true;
  } else if (c === '"') {
   if (field.trim()) { invalid = true; closed = true; }
   else quoted = true;
  } else field += c;
 }
}

function csvHeader(fields: string[] | null) {
 if (!fields) throw new Error('Invalid quoted CSV header.');
 const header = fields.map(name => name.toLowerCase());
 const seen=new Set<string>();
 for(const name of header){
  if(!instrumentColumns.has(name))continue;
  if(seen.has(name))throw new Error('Duplicate CSV column "' + name + '". Rename or remove the duplicate before importing.');
  seen.add(name);
 }
 return header;
}

// JSON.parse validates the syntax but keeps only the last occurrence of a key.
// Walk the validated source once to check top-level instrument keys only.
function prepareJsonFields(line: string, row: Record<string, unknown>) {
 // Every key needs a colon. If the total equals the surviving key count,
 // there cannot be overwritten keys. Nested fields or text may add colons,
 // so any surplus still needs the full check.
 let remaining = Object.keys(row).length;
 for (let i = line.indexOf(':'); i !== -1 && remaining >= 0; i = line.indexOf(':', i + 1)) remaining--;
 // JSON.parse can turn a nonzero decimal into zero before numeric validation.
 if (remaining === 0 && !labelKeys.some(key => typeof row[key] === 'number')
     && !keys.some(key => row[key] === 0) && !timeKeys.some(key => row[key] === 0)) return true;

 const seen = new Set<string>();
 let depth = 0;
 for (let i = 0; i < line.length; i++) {
  const c = line[i];
  if (c === '{' || c === '[') depth++;
  else if (c === '}' || c === ']') depth--;
  else if (c === '"') {
   const start = i;
   let escaped = false;
   while (++i < line.length && line[i] !== '"') {
    if (line[i] === '\\') { escaped = true; i++; }
   }
   if (depth !== 1) continue;
   let next = i + 1;
   while (next < line.length && /\s/.test(line[next])) next++;
   if (line[next] !== ':') continue;
   // Decode escapes so "value" and "val\u0075e" identify the same field.
   const name: string = escaped ? JSON.parse(line.slice(start, i + 1)) : line.slice(start + 1, i);
   if (!instrumentColumns.has(name)) continue;
   if (seen.has(name)) return false;
   seen.add(name);
   // Like CSV, labels are text. Parsed numbers can round together or overflow.
   // Also pass apparent zeros through the same source check as CSV.
   if (typeof row[name] === 'number' && (labelKeys.includes(name) || row[name] === 0)) {
    let from = next + 1;
    while (from < line.length && /\s/.test(line[from])) from++;
    let end = from;
    while (end < line.length && !/[\s,}]/.test(line[end])) end++;
    row[name] = line.slice(from, end);
   }
  }
 }
 return true;
}

function csvRow(cols:string[], header:string[]){
 if(cols.length!==header.length)throw new Error('Invalid CSV column count.');
 return Object.fromEntries(header.map((key,j)=>[key,cols[j]]));
}

// Sparse exports can alternate between aliases. Zero is a populated field.
function normalizeReading(row:Record<string,unknown>){
 for(const group of columnGroups){
  let selected:unknown;
  for(const key of group){
   const field=row[key];
   if(field==null || (typeof field==='string' && !field.trim()))continue;
   if(selected!==undefined || !(typeof field==='string' || (typeof field==='number' && Number.isFinite(field))))return false;
   selected=field;
  }
  row[group[0]]=selected;
 }
 return true;
}
// Replacement characters can silently combine distinct channels or units.
export function parseInstrumentBytes(bytes: ArrayBuffer, filename: string): InstrumentImport {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Cannot read this file as UTF-8. Re-export the original data as UTF-8 CSV or JSONL and try again.');
  }
  return parseInstrumentText(text, filename);
}

export function parseInstrumentText(text:string,filename:string):InstrumentImport{
 if(!text.trim()||text.length>2000000)throw new Error('Select a nonempty data file no larger than 2 MB.');
 if(!/\.(csv|jsonl)$/i.test(filename))throw new Error('Supported formats: CSV or JSONL.');
 const csv=/\.csv$/i.test(filename);
 const records = csv ? csvRecords(text) : null;
 const schema = records ? csvHeader(records.next().value ?? null) : [];
 const lines = records ?? text.split(/\r?\n/).filter(line => line.trim());
 const readings:Reading[]=[];let rejected=0, invalidFields=false, invalidTime=false, duplicateField=false;
 // Use logical data records, since one quoted CSV record can span multiple lines.
 const rejectionExamples: InstrumentImport['rejectionExamples'] = [];
 function reject(reason: string) {
  rejected++;
  if (rejectionExamples.length < 5) rejectionExamples.push({ record: readings.length + rejected, reason });
 }
 for (const line of lines) {
  if (readings.length + rejected >= 12000) throw new Error('Maximum 12,000 rows per import.');
  if (line === null) { reject('Check CSV quoting.'); continue; }
  try{
   const data:unknown=typeof line === 'string' ? JSON.parse(line) : csvRow(line, schema);
   if(!data||typeof data!=='object'||Array.isArray(data)){reject('Use a JSON object for each reading.'); continue;}
   const row=data as Record<string,unknown>;
   if(typeof line==='string' && !prepareJsonFields(line, row)){duplicateField=true;reject('Remove duplicate JSONL reading fields.'); continue;}
   if(!normalizeReading(row)){invalidFields=true;reject('Use one finite number or text value per field. Check for overlapping columns.'); continue;}
   const value=numeric(row,keys);
   if(value===null){reject('Supply a numeric measurement within range.'); continue;}
   // Only absent times may fall back to the accepted reading index.
   const parsedTime=numeric(row,timeKeys);
   if(parsedTime===null && row[timeKeys[0]]!==undefined){invalidTime=true;reject('Supply a numeric time within range or leave it blank.'); continue;}
   // normalizeReading treats blank labels as missing, so '' cannot collide with supplied text.
   readings.push({time:parsedTime,value,index:readings.length,channel:String(row.channel??''),unit:String(row.unit??'')});
  } catch {
   reject(csv ? 'Match the CSV header column count.' : 'Check JSON syntax.');
  }
 }
 if(!readings.length && duplicateField)throw new Error('Duplicate JSONL reading fields. Use each measurement, time, channel or unit field only once per row.');
 if(!readings.length && invalidTime)throw new Error('No valid readings. Use finite numeric times or leave time blank for sample order.');
 if(!readings.length && invalidFields)throw new Error('No valid readings. Use one measurement, time, channel and unit per row. Supply each as text or a finite number.');
 if(!readings.length)throw new Error('No valid numeric readings. Include a value or intensity field.');
 return {format:csv?'CSV':'JSONL',readings,rejected,rejectionExamples,channels:Array.from(new Set(readings.map(r=>r.channel))),units:Array.from(new Set(readings.map(r=>r.unit))),epistemic_state:'UNKNOWN'};
}
// Keep source order within each series. Unit labels are case-sensitive.
function groupReadings(rows: Reading[]) {
 const groups = new Map<string, Reading[]>();
 for (const row of rows) {
  const key = JSON.stringify([row.channel, row.unit]);
  const group = groups.get(key);
  if (group) group.push(row);
  else groups.set(key, [row]);
 }
 return groups;
}

// Pin Unicode 17.0 Cf, Default_Ignorable_Code_Point and White_Space so the
// same labels render identically with older browser Unicode tables. JSON
// already escapes C0 controls. A single ordinary space stays readable.
const ambiguousSpacing = new RegExp([
 String.raw` {2,}|[\u0085\u00a0\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890-\u0891\u08e2`,
 String.raw`\u115f-\u1160\u1680\u17b4-\u17b5\u180b-\u180f\u2000-\u200f\u2028-\u202f\u205f-\u206f`,
 String.raw`\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{110bd}\u{110cd}\u{13430}-\u{1343f}`,
 String.raw`\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]`,
].join(''), 'gu');

// Quote before escaping so a literal backslash stays distinct from an escape.
// Native option names can collapse whitespace or hide Unicode format marks.
function quoteLabel(label: string) {
 return JSON.stringify(label).replace(ambiguousSpacing, run => {
  if (run[0] === ' ') return '\\u0020'.repeat(run.length);
  // JSON escapes use UTF-16 code units, including both halves of a supplementary mark.
  return run.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join('');
 });
}

export function instrumentSeriesLabel({channel, unit}: Reading) {
 return (channel ? quoteLabel(channel) : 'No channel') + ' · ' + (unit ? quoteLabel(unit) : 'No unit');
}

export function instrumentSeries(rows: Reading[]) {
 return Array.from(groupReadings(rows).values());
}

export function matchedInstrumentSeries(baseline: Reading[], comparison: Reading[]) {
 const other = groupReadings(comparison);
 const matches: {left: Reading[]; right: Reading[]}[] = [];
 for (const [key, left] of groupReadings(baseline)) {
  const right = other.get(key);
  if (right) matches.push({left, right});
 }
 return matches;
}

// Neumaier summation retains small contributions when opposite readings cancel.
function compensatedSum(values: number[]) {
 let sum = 0, correction = 0;
 for (const value of values) {
  const next = sum + value;
  correction += Math.abs(sum) >= Math.abs(value)
   ? (sum - next) + value
   : (value - next) + sum;
  sum = next;
 }
 return sum + correction;
}

function instrumentMean(values: number[], divisor: number) {
 if (divisor === 1) return compensatedSum(values) / values.length;
 // Preserve bits lost when dividing subnormal readings. After cancellation
 // restore the original units before division to avoid rounding twice.
 let remainder = 0;
 const scaled = values.map(value => {
  const part = value / divisor;
  remainder += value - part * divisor;
  return part;
 });
 const total = compensatedSum(scaled);
 if (Math.abs(total) <= Number.MAX_VALUE / divisor) {
  return (total * divisor + remainder) / values.length;
 }
 // Here the total exceeds the finite range and the subnormal remainder
 // is too small to affect the result.
 return (total / values.length) * divisor;
}

export function instrumentStatistics(rows:Reading[]){
 if(!rows.length)throw new Error('No readings.');
 if(rows.some(r=>r.unit!==rows[0].unit || r.channel!==rows[0].channel)) {
  throw new Error('Select readings from a single channel and unit.');
 }
 const count = rows.length;
 const values = rows.map(row => row.value);
 let min = Infinity, max = -Infinity;
 for (const value of values) {
  min = Math.min(min, value);
  max = Math.max(max, value);
 }
 if (min === max) return {count, min, max, mean: min, standard_deviation: 0};

 // Only scale the sum when it risks overflow. Powers of two preserve binary precision.
 const magnitude = Math.max(Math.abs(min), Math.abs(max));
 const divisor = magnitude > Number.MAX_VALUE / count / 2 ? 2 ** (1 + Math.ceil(Math.log2(count))) : 1;
 const average = instrumentMean(values, divisor);
 const mean = Math.min(max, Math.max(min, average));

 // Remove any shared offset before normalizing so even adjacent readings stay distinct.
 // With mixed signs, centering at zero avoids overflowing the range.
 const origin = min > 0 ? min : max < 0 ? max : 0;
 const scale = Math.max(max - origin, origin - min);
 const normalized = values.map(v => (v - origin) / scale);
 const center = compensatedSum(normalized) / count;
 const variance = compensatedSum(normalized.map(v => (v - center) ** 2)) / count;
 // Population variance of values in [-1, 1] is at most one, modulo rounding.
 const standard_deviation = Math.sqrt(Math.min(1, variance)) * scale;
 return {count, min, max, mean, standard_deviation};
}

export function recordedTimeRange(rows: Reading[]) {
 let min = Infinity, max = -Infinity, timed = 0;
 for (const {time} of rows) {
  if (time === null) continue;
  min = Math.min(min, time);
  max = Math.max(max, time);
  timed++;
 }
 return timed ? {min, max, timed} : null;
}

// Decide from the entire selected series before reducing it for display.
// A missing time must not turn a sample index into a timestamp.
export function instrumentHorizontalAxis(rows: Reading[]) {
 const missing = rows.reduce((count, row) => count + (row.time === null ? 1 : 0), 0);
 const coordinate = (row: Reading) => missing || row.time === null ? row.index : row.time;
 return { coordinate, missing };
}

// Reserve both endpoints and two extrema per contiguous group of samples.
// Use source order even when timestamps repeat or go backwards.
export function instrumentPlotSamples(rows: Reading[]): Reading[] {
 const limit = 750;
 if (rows.length <= limit) return rows;
 // A timestamp reversal can put either horizontal bound inside a bucket.
 // Reserve space only for bounds the endpoints do not already represent.
 const { coordinate } = instrumentHorizontalAxis(rows);
 const last = rows[rows.length - 1];
 let left = coordinate(rows[0]) <= coordinate(last) ? rows[0] : last;
 let right = left === last ? rows[0] : last;
 for (const row of rows) {
  if (coordinate(row) < coordinate(left)) left = row;
  if (coordinate(row) > coordinate(right)) right = row;
 }
 const bounds = [left, right].filter(row => row !== rows[0] && row !== last);
 const groups = Math.floor((limit - 2 - bounds.length) / 2);
 const interior = rows.length - 2;
 const samples = [rows[0]];
 let start = 1;
 for (let group = 1; group <= groups; group++) {
  const end = 1 + Math.floor(group * interior / groups);
  let low = start, high = start;
  for (let i = start + 1; i < end; i++) {
   if (rows[i].value < rows[low].value) low = i;
   if (rows[i].value >= rows[high].value) high = i;
  }
  samples.push(rows[Math.min(low, high)], rows[Math.max(low, high)]);
  start = end;
 }
 samples.push(last);
 if (bounds.length) {
  for (const row of bounds) if (!samples.includes(row)) samples.push(row);
  samples.sort((a, b) => a.index - b.index);
 }
 return samples;
}

// Map finite readings to the full axis, even below 1e-8 or across an overflowing span.
export function instrumentAxisFraction(value: number, min: number, max: number): number {
 if (min === max) return 0;
 const span = max - min;
 if (Number.isFinite(span)) return (value - min) / span;
 return (value / 2 - min / 2) / (max / 2 - min / 2);
}

// Keep the shortest round-trip spelling of the computed number, including signed zero.
export function formatInstrumentNumber(value: number): string {
 return Object.is(value, -0) ? '-0' : String(value);
}
