const fs = require("fs");
const path = require("path");

const DATA_FILE = path.join(__dirname, "data", "crop_yield.csv");
const MODEL_FILE = path.join(__dirname, "data", "yield_model.json");

function parseCsv(text) {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  const input = text.replace(/^\uFEFF/, "");

  for (let index = 0; index < input.length; index++) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') {
        field += '"';
        index++;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ",") {
      record.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && input[index + 1] === "\n") index++;
      record.push(field);
      if (record.some((value) => value.trim())) records.push(record);
      record = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error("The training CSV contains an unterminated quoted field.");
  if (field.length || record.length) {
    record.push(field);
    if (record.some((value) => value.trim())) records.push(record);
  }

  const headers = records.shift();
  if (!headers || !headers.length) throw new Error("The training CSV is empty.");
  return records.map((values) => Object.fromEntries(
    headers.map((header, index) => [header.trim(), (values[index] || "").trim()])
  ));
}

function unique(values) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function solve(matrix, vector) {
  const n = vector.length;
  const augmented = matrix.map((row, index) => [...row, vector[index]]);
  for (let column = 0; column < n; column++) {
    let pivot = column;
    for (let row = column + 1; row < n; row++) {
      if (Math.abs(augmented[row][column]) > Math.abs(augmented[pivot][column])) pivot = row;
    }
    [augmented[column], augmented[pivot]] = [augmented[pivot], augmented[column]];
    const divisor = augmented[column][column] || 1e-12;
    for (let index = column; index <= n; index++) augmented[column][index] /= divisor;
    for (let row = 0; row < n; row++) {
      if (row === column) continue;
      const factor = augmented[row][column];
      for (let index = column; index <= n; index++) {
        augmented[row][index] -= factor * augmented[column][index];
      }
    }
  }
  return augmented.map((row) => row[n]);
}

function encodeRow(row, featureNames) {
  const values = {
    "numeric:year": Number(row.Year) - 2015,
    "numeric:land": Number(row.Land_hectares) / 1000
  };
  featureNames.categories.forEach((category) => {
    values[`cat:${category}:${row[category]}`] = 1;
  });
  return [1, ...featureNames.names.map((name) => values[name] || 0)];
}

function trainRidge(rows, featureNames, ridge = 1) {
  const features = rows.map((row) => encodeRow(row, featureNames));
  const targets = rows.map((row) => row.Yield_tonnes_per_hectare);
  const targetMean = mean(targets);
  const size = features[0].length;
  const xTx = Array.from({ length: size }, () => Array(size).fill(0));
  const xTy = Array(size).fill(0);

  features.forEach((featureRow, rowIndex) => {
    const active = [];
    featureRow.forEach((value, index) => {
      if (value !== 0) active.push(index);
    });
    const centeredTarget = targets[rowIndex] - targetMean;
    active.forEach((left) => {
      xTy[left] += featureRow[left] * centeredTarget;
      active.forEach((right) => {
        xTx[left][right] += featureRow[left] * featureRow[right];
      });
    });
  });

  for (let index = 0; index < size; index++) xTx[index][index] += ridge;
  const coefficients = solve(xTx, xTy);
  return { coefficients, targetMean };
}

function predictRow(model, row) {
  const features = encodeRow(row, model.featureNames);
  return Math.max(0, model.targetMean + features.reduce((sum, value, index) => sum + value * model.coefficients[index], 0));
}

function metrics(actual, predicted) {
  const actualMean = mean(actual);
  const ssRes = actual.reduce((sum, value, index) => sum + (value - predicted[index]) ** 2, 0);
  const ssTot = actual.reduce((sum, value) => sum + (value - actualMean) ** 2, 0);
  const r2 = ssTot === 0 ? 1 : 1 - ssRes / ssTot;
  const mae = actual.reduce((sum, value, index) => sum + Math.abs(value - predicted[index]), 0) / actual.length;
  const mape = actual.reduce((sum, value, index) => sum + Math.abs((value - predicted[index]) / value), 0) / actual.length * 100;
  return { r2, accuracyPercent: Math.max(0, 100 - mape), mae, mape };
}

function buildFeatureNames(rows) {
  const categories = ["Crop", "Region", "District"];
  const names = ["numeric:year", "numeric:land"];
  categories.forEach((category) => {
    unique(rows.map((row) => row[category])).forEach((value) => names.push(`cat:${category}:${value}`));
  });
  return { categories, names };
}

function normalizeRow(row) {
  const Year = Number(row.YEAR);
  const Land_hectares = Number(row["AREA (Ha)"]);
  const Yield_tonnes_per_hectare = Number(row["YIELD (Mt/Ha)"]);
  const Crop = row.CROP.trim();
  const Region = row.REGION.trim().toUpperCase();
  const District = row.DISTRICT.trim();
  if (
    !Number.isInteger(Year) ||
    !Number.isFinite(Land_hectares) || Land_hectares <= 0 ||
    !Number.isFinite(Yield_tonnes_per_hectare) || Yield_tonnes_per_hectare <= 0 ||
    !Crop || !Region || !District
  ) return null;
  return { Crop, Region, District, Year, Land_hectares, Yield_tonnes_per_hectare };
}

const sourceRows = parseCsv(fs.readFileSync(DATA_FILE, "utf8"));
const rows = sourceRows.map(normalizeRow).filter(Boolean);
if (!rows.length) throw new Error("The training CSV has no rows with valid crop yields.");

const years = rows.map((row) => row.Year);
const minimumYear = Math.min(...years);
const maximumYear = Math.max(...years);
const trainingRows = rows.filter((row) => row.Year < maximumYear);
const testRows = rows.filter((row) => row.Year === maximumYear);
if (!trainingRows.length || !testRows.length) {
  throw new Error("The dataset needs multiple years to evaluate on a later-year holdout.");
}

const evaluationFeatures = buildFeatureNames(trainingRows);
const evaluationModel = trainRidge(trainingRows, evaluationFeatures);
const evaluation = metrics(
  testRows.map((row) => row.Yield_tonnes_per_hectare),
  testRows.map((row) => predictRow({ ...evaluationModel, featureNames: evaluationFeatures }, row))
);

const featureNames = buildFeatureNames(rows);
const model = trainRidge(rows, featureNames);
const areas = rows.map((row) => row.Land_hectares);
const districtsByRegion = {};
rows.forEach((row) => {
  if (!districtsByRegion[row.Region]) districtsByRegion[row.Region] = [];
  districtsByRegion[row.Region].push(row.District);
});
Object.keys(districtsByRegion).forEach((region) => {
  districtsByRegion[region] = unique(districtsByRegion[region]);
});

const savedModel = {
  algorithm: "Ridge linear regression",
  ridgeParameter: 1,
  trainedAt: new Date().toISOString(),
  targetMean: model.targetMean,
  coefficients: model.coefficients,
  featureNames,
  inputs: {
    crops: unique(rows.map((row) => row.Crop)),
    regions: unique(rows.map((row) => row.Region)),
    districtsByRegion,
    minimumYear,
    maximumYear,
    minimumLandHectares: Math.min(...areas),
    maximumLandHectares: Math.max(...areas)
  },
  dataset: {
    source: "User-supplied Ghana crop production dataset",
    sourceRows: sourceRows.length,
    trainingRows: rows.length,
    excludedRows: sourceRows.length - rows.length,
    years: [minimumYear, maximumYear]
  },
  evaluation: {
    method: "Temporal holdout on the latest observed year",
    holdoutYear: maximumYear,
    trainingSamples: trainingRows.length,
    samples: testRows.length,
    r2: Number(evaluation.r2.toFixed(6)),
    accuracyPercent: Number(evaluation.accuracyPercent.toFixed(2)),
    mae: Number(evaluation.mae.toFixed(6)),
    mapePercent: Number(evaluation.mape.toFixed(2))
  }
};

fs.writeFileSync(MODEL_FILE, JSON.stringify(savedModel, null, 2));
console.log(JSON.stringify(savedModel, null, 2));
