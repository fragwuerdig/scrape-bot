const fs = require('fs');
const path = require('path');
const { Command } = require('commander');
const csv = require('csv-parser');

async function parseWeightsCsv(csvFile) {
    const inputPath = path.resolve(process.cwd(), csvFile);

    if (!fs.existsSync(inputPath)) {
        throw new Error(`Input file not found: ${inputPath}`);
    }

    const rows = [];

    await new Promise((resolve, reject) => {
        fs.createReadStream(inputPath)
            .on('error', reject)
            .pipe(csv({
                headers: ['address', 'weight'],
                strict: true,
                skipLines: 0,
                mapValues: ({ header, value }) => {
                    if (header === 'address') {
                        return value.trim();
                    }
                    if (header === 'weight') {
                        return value.trim();
                    }
                    return value;
                }
            }))
            .on('data', (row) => {
                const weight = Number(row.weight);
                if (!row.address) {
                    reject(new Error('Found row without address'));
                    return;
                }
                if (Number.isNaN(weight)) {
                    reject(new Error(`Invalid weight for ${row.address}`));
                    return;
                }
                rows.push({ address: row.address, weight });
            })
            .on('end', resolve)
            .on('error', reject);
    });

    return rows;
}

async function csvToJson(csvFile, jsonFile) {
    const rows = await parseWeightsCsv(csvFile);
    const outputPath = path.resolve(process.cwd(), jsonFile);
    await fs.promises.writeFile(outputPath, JSON.stringify(rows, null, 2));
    return outputPath;
}

async function csvToManagedJson(csvFile, jsonFile, cw20Address, adminAddress) {
    const rows = await parseWeightsCsv(csvFile);
    const payload = {
        managed_denom: {
            cw20: cw20Address || ''
        },
        weights: rows.map(({ address, weight }) => [address, weight.toString()]),
        admin: adminAddress || ''
    };

    const outputPath = path.resolve(process.cwd(), jsonFile);
    await fs.promises.writeFile(outputPath, JSON.stringify(payload, null, 2));
    return outputPath;
}

const program = new Command();

program
    .name('weights-csv-utils')
    .description('Utilities for working with delegator weight CSV files')
    .version('1.0.0');

program
    .command('csv-to-json <input> <output>')
    .description('Convert a weights CSV (address,weight) into JSON array with address/weight fields')
    .action(async (input, output) => {
        try {
            const outputPath = await csvToJson(input, output);
            console.log(`JSON written to ${outputPath}`);
        } catch (err) {
            console.error('Failed to convert CSV:', err.message);
            process.exitCode = 1;
        }
    });

program
    .command('csv-to-managed-json <input> <output>')
    .description('Convert weights CSV into managed denom JSON layout expected by the on-chain contract')
    .option('--cw20 <address>', 'CW20 managed denom address')
    .option('--admin <address>', 'Admin wallet address')
    .action(async (input, output, options) => {
        try {
            const outputPath = await csvToManagedJson(input, output, options.cw20, options.admin);
            console.log(`Managed JSON written to ${outputPath}`);
        } catch (err) {
            console.error('Failed to convert CSV:', err.message);
            process.exitCode = 1;
        }
    });

program.parse(process.argv);
