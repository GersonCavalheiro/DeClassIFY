import newRules from '../rules/rules.json'

function normalizeText(text) {
    return text
        .replace(/\u00ad[ \t]*\r?\n[ \t]*/g, "")
        .replaceAll("\u00ad", "")
        .normalize("NFKD")
        .toLowerCase()
        .replace(/\p{M}/gu, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

const validationStrategy = "Validation Strategy";
const validationRules = new Map(
    Object.entries(newRules[validationStrategy]).flatMap(([label, rules]) =>
        rules.map((rule) => [normalizeText(rule), label])
    )
);
// Prefer the longer expression when two matches start at the same word.
const validationAlternatives = [...validationRules.keys()].sort((a, b) => b.length - a.length).join("|");
const validationPattern = new RegExp(`(?<!\\S)(?:${validationAlternatives})(?!\\S)`, "gu");

const compiledRules = Object.entries(newRules)
    .filter(([dimension]) => dimension !== validationStrategy)
    .map(([dimension, classes]) => [
        dimension,
        Object.entries(classes).map(([label, rules]) => {
            const uniqueRules = new Set(rules.map(normalizeText).filter(Boolean));
            const patterns = Array.from(uniqueRules, (rule) => new RegExp(`(?<!\\S)${rule}(?!\\S)`, "gu"));
            return [label, patterns];
        }),
    ]);

function touchesPreviousItem(previous, current) {
    // PDF.js may split a word when the font changes without advancing past the word.
    if (previous.dir !== "ltr" || current.dir !== "ltr" ||
        !previous.transform || !current.transform ||
        previous.transform[1] !== 0 || current.transform[1] !== 0) {
        return false;
    }

    const previousX = previous.transform[4];
    const currentX = current.transform[4];
    const fontHeight = Math.min(previous.height, current.height);
    const tolerance = fontHeight * 0.12;
    return currentX > previousX &&
        Math.abs(current.transform[5] - previous.transform[5]) <= tolerance &&
        Math.abs(currentX - previousX - previous.width) <= tolerance;
}

function getMaxLoc(obj, abstainOnTie) {
    let keyWithMaxValue = null;
    let maxValue = 0;
    let tied = false;
    for (const [key, value] of Object.entries(obj)) {
        if (value > maxValue) {
            keyWithMaxValue = key;
            maxValue = value;
            tied = false;
        } else if (value === maxValue) {
            tied = true;
        }
    }
    if (maxValue === 0 || (abstainOnTie && tied)) {
        return "None";
    }
    // Capitaliza a primeira letra de keyWithMaxValue
    if (keyWithMaxValue !== null) {
        keyWithMaxValue = keyWithMaxValue.charAt(0).toUpperCase() + keyWithMaxValue.slice(1);
    }
    return keyWithMaxValue;
}

class DeclassifyService {
    constructor({ knnReferences } = {}) {
        this.knnReferences = knnReferences;
    }

    async loadPdf(document, { render = false } = {}) {
        const assetUrl = chrome.runtime.getURL("build/pdfjs/");
        const { getDocument, GlobalWorkerOptions } = await import(`${assetUrl}build/pdf.min.mjs`);
        GlobalWorkerOptions.workerSrc = `${assetUrl}build/pdf.worker.min.mjs`;
        return getDocument({
            data: document.bytes.slice(),
            cMapUrl: `${assetUrl}cmaps/`,
            iccUrl: `${assetUrl}iccs/`,
            standardFontDataUrl: `${assetUrl}standard_fonts/`,
            wasmUrl: `${assetUrl}wasm/`,
            disableWorkerRendering: !render,
        });
    }

    async classify(document, pdf, signal) {
        const metadata = await pdf.getMetadata();
        const title = metadata.info.Title || document.filename;
        const classificationsOccurances = await this.countClassificationsOccurances(pdf, signal);
        const results = this.generateResults(classificationsOccurances);
        return { title, results, classificationsOccurances };
    }

    async countClassificationsOccurances(pdf, signal) {
        const classifications = Object.fromEntries(Object.entries(newRules).map(([dimension, classes]) => [
            dimension,
            Object.fromEntries(Object.keys(classes).map((label) => [label, 0])),
        ]));

        for (let number = 1; number <= pdf.numPages; number++) {
            signal?.throwIfAborted();
            const page = await pdf.getPage(number);
            const text = await this.getPageText(page);
            for (const phrase of text.match(validationPattern) ?? []) {
                classifications[validationStrategy][validationRules.get(phrase)]++;
            }
            for (const [dimension, classes] of compiledRules) {
                for (const [label, patterns] of classes) {
                    for (const pattern of patterns) {
                        classifications[dimension][label] += text.match(pattern)?.length ?? 0;
                    }
                }
            }
        }
        return classifications;
    }

    generateResults(classificationsOccurances) {
        if (this.knnReferences !== undefined) {
            return Object.fromEntries(Object.entries(classificationsOccurances).map(
                ([dimension, counts]) => [dimension, this.findNearestLabel(dimension, counts)]
            ));
        }
        const results = {};
        for (const classification in classificationsOccurances) {
            results[classification] = getMaxLoc(classificationsOccurances[classification], classification === validationStrategy);
        }
        return results;
    }

    findNearestLabel(dimension, counts) {
        const features = Object.entries(counts).map(([label, count]) => [label, count > 0]);
        if (!features.some(([, present]) => present)) return "None";

        let nearestDistance = Infinity;
        const nearestLabels = new Set();
        for (const reference of this.knnReferences) {
            const label = reference.labels[dimension];
            const referenceCounts = reference.counts[dimension];
            if (!label || label === "None" || !referenceCounts) continue;

            let distance = 0;
            let hasEvidence = false;
            for (const [feature, present] of features) {
                const referencePresent = referenceCounts[feature] > 0;
                hasEvidence ||= referencePresent;
                distance += Number(present !== referencePresent);
            }
            if (!hasEvidence || distance > nearestDistance) continue;
            if (distance < nearestDistance) {
                nearestDistance = distance;
                nearestLabels.clear();
            }
            nearestLabels.add(label);
        }
        return nearestLabels.size === 1 ? nearestLabels.values().next().value : "None";
    }

    async getPageText(page) {
        const pageTextContent = await page.getTextContent();
        return this.extractNormalizedText(pageTextContent);
    }

    extractNormalizedText(pageTextContent) {
        const parts = [];
        let previous;
        for (const item of pageTextContent.items) {
            if (typeof item.str !== "string") continue;

            if (previous && !previous.hasEOL && item.str &&
                !/\s$/.test(previous.str) && !/^\s/.test(item.str) &&
                !touchesPreviousItem(previous, item)) {
                parts.push(" ");
            }
            parts.push(item.str);
            if (item.hasEOL) parts.push("\n");
            if (item.str || item.hasEOL) previous = item;
        }
        return normalizeText(parts.join(""));
    }

}


export default DeclassifyService
