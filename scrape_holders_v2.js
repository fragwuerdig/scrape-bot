const axios = require('axios');
const { Command } = require('commander');
const { Client } = require('pg');
require('dotenv').config();
const fs = require('fs');
const path = require('path');

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function getIds(token) {
    try {
        const query = `SELECT id FROM snapshots_holders_v2 WHERE token='${token}' ORDER BY created DESC`;
        const result = await client.query(query);
        return result.rows.map(row => row.id);
    } catch (error) {
        console.error('Error executing query:', error);
        throw error;
    }
}

async function byIdFiltered(id, min_holding, max_holding) {
    try {
        const query = `SELECT holder, (CASE WHEN amount > ${max_holding} THEN ${max_holding} ELSE amount END) FROM holders_v2 WHERE id=${id} AND amount >= ${min_holding} ORDER BY amount DESC`;
        const result = await client.query(query);
        return result.rows;
    } catch (error) {
        console.error('Error executing query:', error);
        throw error;
    }
}

async function getAccounts(token) {
    var last = ""
    var resArray = []
    while (true) {
        try {
            const query = (last === "") ? '{"all_accounts": {"limit":30}}' : `{"all_accounts": {"start_after":"${last}","limit":30}}`;
            const queryBase64 = Buffer.from(query).toString('base64');
            const url = `https://terra-classic-lcd.publicnode.com/cosmwasm/wasm/v1/contract/${token}/smart/${queryBase64}`
            res = await axios.get(url)
            const tmpArray = res.data.data.accounts;
            if (tmpArray.length == 0) {
                break;
            }
            resArray = resArray.concat(tmpArray);
            last = tmpArray[tmpArray.length - 1];
        } catch (error) {
            console.error('Error:', error);
            break;
        }
    }
    return resArray;
}

async function getAccountBalances(token, holders) {
    var promiseArray = []
    for (const holder of holders) {
        const query = `{"balance":{"address":"${holder}"}}`
        const queryBase64 = Buffer.from(query).toString('base64');
        const url = `https://terra-classic-lcd.publicnode.com/cosmwasm/wasm/v1/contract/${token}/smart/${queryBase64}`
        const promise = axios.get(url)
        promiseArray.push({address: holder, balance: promise});
        sleep(200);
    }
    const resolvedPromises = await Promise.all(promiseArray.map(async (promiseObj) => {
        const response = await promiseObj.balance;
        return { address: promiseObj.address, balance: Number(response.data.data.balance)};
    }));
    return resolvedPromises;
}

async function newSnapshot(client, token) {
    const timestamp = new Date().toISOString();
    const query = `INSERT INTO snapshots_holders_v2 (created, token) VALUES ('${timestamp}', '${token}') RETURNING id`;
    const result = await client.query(query);
    const autoIdx = result.rows[0].id;
    return autoIdx;
}

async function insertHoldersIntoDB(client, id, holders) {
    for (const holder of holders) {
        await client.query('INSERT INTO holders_v2 (id, holder, amount) VALUES ($1, $2, $3)', [id, holder.address, holder.balance]);
    }
}

async function getHoldersAirdropEligibilityCSV(token, min_holding, max_holding, periods, blacklist) {
    try {
        let ids = await getIds(token);
        if (ids.length == 0) {
            console.log("No snapshots found for this token");
            process.exit(1);
        }
        ids = ids.slice(0, periods);
        
        // get (airdrop filtered) holders for each snapshot
        const mapped = await Promise.all(ids.map(async (id) => {
            const result = await byIdFiltered(id, min_holding, max_holding);
            return result.reduce((acc, row) => {
                const amount = Number(row.amount);
                if (acc.has(row.holder)) {
                    acc.set(row.holder, Number(acc.get(row.holder)) + amount);
                } else {
                    acc.set(row.holder, amount);
                }
                return acc;
            }, new Map());
        }));

        // merge the maps - sum up the amounts for each delegator
        const mergedMap = mapped.reduce((acc, map) => {
            for (const [key, value] of map) {
                if (acc.has(key)) {
                    acc.set(key, Number(acc.get(key)) + value);
                } else {
                    acc.set(key, value);
                }
            }
            return acc;
        }, new Map());

        // calculate the average holding amount for each delegator
        const averageMap = new Map();
        for (const [key, value] of mergedMap) {
            const average = Math.floor(value / ids.length);
            averageMap.set(key, average);
        }

        // blacklist wallets
        for (const wallet of blacklist) {
            averageMap.delete(wallet);
        }

        const averageSum = Array.from(averageMap.values()).reduce((acc, amount) => acc + amount, 0);

        var objects = []
        var weights_sum = 0;
        averageMap.forEach((value, key) => {
            const weight = value/averageSum;
            weights_sum += weight;
            objects.push([key, weight.toFixed(10)]);
        });
        
        return objects;
    } catch (error) {
        console.error('Error executing query:', error);
        throw error;
    }   
}

function validateAndCorrectWeightsToSumToOne(objects) {
    var sum = 0;
    objects.forEach((obj) => {
        sum += Number(obj[1]);
    });
    //console.log("uncorrected sum", sum);
    objects[0][1] = (Number(objects[0][1]) + (1 - sum)).toFixed(10);

    sum = 0;
    objects.forEach((obj) => {
        sum += Number(obj[1]);
    });
    //console.log("corrected sum", sum);
    return objects;
}


const client = new Client({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASS,
    port: process.env.DB_PORT,
});

let program = new Command();

program
    .name('scrape-holders')
    .description('CLI to interact with the Scrape Holders application')
    .version('1.0.0');

program
    .command('scrape-holders <token>')
    .description('Fetch holders for the given token')
    .action(async (token) => {
        console.log(`Fetching holders of token: ${token}...`);
        try {
            //const delegators = await fetchDelegations(validator);
            //await client.connect();
            //const id = await newSnapshot(client, validator);
            //await saveSnapshotData(client, id, delegators)
            await client.connect();
            const accounts = await getAccounts(token);
            const balances = await getAccountBalances(token, accounts);
            const filteredBalances = balances.filter(balance => balance.balance > 0);
            const id = await newSnapshot(client, token);
            await insertHoldersIntoDB(client, id, filteredBalances);
            process.exit(0);
        } catch (err) {
            console.log("Error fetching delegations:", err);
        }
    });

program
    .command('get-weights <token> <outfile>')
    .description('Get weights for holders of the specified token')
    .option('--cap <integer>', 'max. staked amount to consider')
    .option('--min <integer>', 'min. staked amount to consider')
    .option('--blacklist <string>', 'blacklist json file')
    .option('--periods <integer>', 'number of latest snapshots to consider')
    .action(async (token, outfile, options) => {
        try {
            await client.connect();
            const cap = options.cap ? parseInt(options.cap, 10) : Number.MAX_SAFE_INTEGER;
            const min = options.min ? parseInt(options.min, 10) : 1;
            if ( options.blacklist && !fs.existsSync(options.blacklist) ) {
                console.error('Blacklist file does not exist:', options.blacklist);
                process.exit(1);
            }
            var blacklistContent = "[]"
            if ( options.blacklist ) {
                blacklistContent = fs.readFileSync(options.blacklist, 'utf-8');
                if (blacklistContent.length === 0) {
                    console.error('Blacklist file is empty:', options.blacklist);
                    process.exit(1);
                }
            }
            const blacklist = JSON.parse(blacklistContent);
            const periods = options.periods ? parseInt(options.periods, 10) : 1;
            const eligibility = await getHoldersAirdropEligibilityCSV(token, min, cap, periods, blacklist)
            const corrected = validateAndCorrectWeightsToSumToOne(eligibility);
            const csv = corrected.map(row => row.join(',')).join('\n');
            const outputPath = path.resolve(process.cwd(), outfile);
            fs.writeFile(outputPath, csv, (err) => {
                if (err) {
                    console.error('Error writing to file:', err);
                    process.exit(1);
                }
                console.log(`Weights successfully written to ${outputPath}`);
                process.exit(0);
            });
        } catch (err) {
            console.log("Error getting weights:", err);
        }

        // Add your logic here to handle the cap and process the weights
    });

program.parse(process.argv);
