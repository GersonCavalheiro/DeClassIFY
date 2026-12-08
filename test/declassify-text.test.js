import assert from "node:assert/strict";
import { test } from "node:test";
import json from "@rollup/plugin-json";
import { rollup } from "rollup";

const bundle = await rollup({
    input: new URL("../src/services/declassify.service.js", import.meta.url).pathname,
    plugins: [json()],
});
const { output: [{ code }] } = await bundle.generate({ format: "es" });
await bundle.close();
const { default: DeclassifyService } = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
);
const classifier = new DeclassifyService();

function pdfWithText(items) {
    return {
        numPages: 1,
        async getPage() {
            return { async getTextContent() { return { items } } };
        },
    };
}

test("extracts separate words and lines without splitting touching runs of the same word", () => {
    const item = (str, x, y, width, hasEOL = false) => ({
        str, dir: "ltr", transform: [10, 0, 0, 10, x, y], width, height: 10, hasEOL,
    });
    const items = [
        item("Evo", 20, 100, 14),
        { type: "beginMarkedContent" },
        item("lução", 34, 100, 22),
        item("das", 60, 100, 15, true),
        item("tecnologias", 20, 85, 48),
    ];
    assert.equal(classifier.extractNormalizedText({ items }), "evolucao das tecnologias");
});

test("normalizes diacritics, compatibility characters, punctuation and soft line hyphens", () => {
    const items = [
        { str: "TECNOLO\u00ad", hasEOL: true },
        { str: "gias – ﬁltros\t2/3" },
    ];
    assert.equal(classifier.extractNormalizedText({ items }), "tecnologias filtros 2 3");
});

test("scores a rule with diacritics across a line break and counts duplicate rules only once", async () => {
    const counts = await classifier.countClassificationsOccurances(pdfWithText([
        { str: "EVOLUCA\u0303O das", hasEOL: true },
        { str: "tecnologias." },
        { str: "Real life." },
    ]));
    assert.equal(counts.Environment["In Vivo"], 1);
    assert.equal(counts.Environment.Real, 1);
});

test("matches whole words and counts repeated occurrences of the same expression", async () => {
    const counts = await classifier.countClassificationsOccurances(pdfWithText([
        { str: "Unreal life. Real-life; real life. Real lifetime." },
    ]));
    assert.equal(counts.Environment.Real, 2);
});

test("distinguishes validation strategies in English and Portuguese", async () => {
    const examples = [
        ["We conducted a pilot study to refine the sample.", "Pilot"],
        ["We ran a controlled experiment with random assignment.", "Experiment"],
        ["A revisão sistemática da literatura incluiu estudos primários.", "Literature Review"],
        ["Fizemos um estudo de caso-controle com pareamento.", "Case Control"],
        ["O estudo de caso acompanhou uma única equipe.", "Case Study"],
        ["We used grounded theory to code our interviews.", "Grounded Theory"],
        ["A análise de dados secundários usou registros institucionais.", "Secondary Data"],
    ];
    for (const [str, expected] of examples) {
        const counts = await classifier.countClassificationsOccurances(pdfWithText([{ str }]));
        const scores = counts["Validation Strategy"];
        assert.equal(Object.hasOwn(scores, ""), false);
        assert.deepEqual(Object.entries(scores).filter(([, score]) => score > 0), [[expected, 1]]);
        assert.equal(classifier.generateResults(counts)["Validation Strategy"], expected);
    }
});

test("returns None for weak evidence and ties, and selects a unique leader", async () => {
    const examples = [
        ["We applied computational methods to the data.", "None"],
        ["A case study followed a controlled experiment.", "None"],
        ["A case study followed a controlled experiment. The case study used interviews.", "Case Study"],
    ];
    for (const [str, expected] of examples) {
        const counts = await classifier.countClassificationsOccurances(pdfWithText([{ str }]));
        assert.equal(classifier.generateResults(counts)["Validation Strategy"], expected);
    }
});

function environmentReference(counts, label) {
    return { counts: { Environment: counts }, labels: { Environment: label } };
}

test("classifies a PDF by the nearest reference using binary L1 distance", async () => {
    const knn = new DeclassifyService({ knnReferences: [
        environmentReference({ Real: 1, "In Vivo": 1 }, "In Vivo"),
        environmentReference({ Real: 1 }, "Real"),
    ] });
    const pdf = pdfWithText([{ str: "Real life. Real life." }]);
    pdf.getMetadata = async () => ({ info: {} });

    // Query [1, 0] has distance 1 to [1, 1] and 0 to [1, 0].
    const { results, classificationsOccurances } = await knn.classify({ filename: "article.pdf" }, pdf);
    assert.equal(classificationsOccurances.Environment.Real, 2);
    assert.equal(results.Environment, "Real");
    assert.equal(results["Validation Strategy"], "None");
});

test("abstains for conflicting nearest labels or missing evidence", () => {
    const real = environmentReference({ Real: 1 }, "Real");
    const inVivo = environmentReference({ "In Vivo": 1 }, "In Vivo");
    const knn = new DeclassifyService({ knnReferences: [real, inVivo] });

    // Query [1, 1] has distance 1 to both [1, 0] and [0, 1].
    assert.equal(knn.generateResults({ Environment: { Real: 1, "In Vivo": 1 } }).Environment, "None");
    assert.equal(knn.generateResults({ Environment: { Real: 0, "In Vivo": 0 } }).Environment, "None");

    const agreement = new DeclassifyService({ knnReferences: [
        real,
        environmentReference({ "In Vivo": 1 }, "Real"),
    ] });
    assert.equal(agreement.generateResults({ Environment: { Real: 1, "In Vivo": 1 } }).Environment, "Real");

    const empty = new DeclassifyService({ knnReferences: [] });
    assert.equal(empty.generateResults({ Environment: { Real: 1 } }).Environment, "None");
});
