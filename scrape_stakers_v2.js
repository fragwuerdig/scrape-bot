const { Client } = require('pg');
const axios = require('axios');
const { Command } = require('commander');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const BASE_URL = process.env.SCRAPE_STAKERS_BASE_URL;
if (!BASE_URL) {
    console.log('BASE_URL_SCRAPE_STAKERS is not set')
    process.exit(1);
}

if (! process.env.DB_USER || ! process.env.DB_HOST || ! process.env.DB_NAME || ! process.env.DB_PASS || ! process.env.DB_PORT) {
    console.log('DB credentials are not set')
    process.exit(1);
}

async function getIds(validator) {
    try {
        const query = `SELECT id FROM snapshots_delegators_v2 WHERE operator='${validator}' ORDER BY created DESC`;
        const result = await client.query(query);
        return result.rows.map(row => row.id);
    } catch (error) {
        console.error('Error executing query:', error);
        throw error;
    }
}

async function byIdFiltered(id, min_delegation, max_delegation) {
    try {
        const query = `SELECT delegator, (CASE WHEN amount > ${max_delegation} THEN ${max_delegation} ELSE amount END) FROM delegators_v2 WHERE id=${id} AND amount >= ${min_delegation} ORDER BY amount DESC`;
        const result = await client.query(query);
        return result.rows;
    } catch (error) {
        console.error('Error executing query:', error);
        throw error;
    }
}

async function getStakersAirdropEligibilityCSV(validator, min_delegation, max_delegation, periods, blacklist) {
    try {
        let ids = await getIds(validator);
        if (ids.length == 0) {
            console.log("No snapshots found for this validator");
            process.exit(1);
        }
        ids = ids.slice(0, periods);
        
        // get (airdrop filtered) stakers for each snapshot
        const mapped = await Promise.all(ids.map(async (id) => {
            const result = await byIdFiltered(id, min_delegation, max_delegation);
            return result.reduce((acc, row) => {
                const amount = Number(row.amount);
                if (acc.has(row.delegator)) {
                    acc.set(row.delegator, Number(acc.get(row.delegator)) + amount);
                } else {
                    acc.set(row.delegator, amount);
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

        // calculate the average staking amount for each delegator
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

const fetchDelegations = async (validator) => {
    const url = `${BASE_URL}/cosmos/staking/v1beta1/validators/${validator}/delegations`;
    
    var all_delegations = [];
    var offset = 1;
    var limit = 100;

    while (true) {
        try {
            const response = await axios.get(url + `?pagination.limit=${limit}&pagination.offset=${offset}`);
            delegations = response.data.delegation_responses;
            if (delegations.length == 0) {
                break;
            }
            all_delegations.push(...delegations);
            all_delegations = all_delegations.flat();
            offset += limit;
        } catch (err) {
            console.log('Could not Fetch delegators')
            console.log(err)
            return undefined;
        }
    }

    var all_delegations_mapped = all_delegations.map(delegation => {
        return{address: delegation.delegation.delegator_address, amount: Number(delegation.balance.amount)}
    })

    var map_delegators_to_amount = new Map();
    all_delegations_mapped.forEach((delegation) => {
        if (map_delegators_to_amount.has(delegation.address)) {
            map_delegators_to_amount.set(delegation.address, map_delegators_to_amount.get(delegation.address) + delegation.amount)
        } else {
            map_delegators_to_amount.set(delegation.address, delegation.amount)
        }
    })

    return map_delegators_to_amount

}

const newSnapshot = async (client, validator) => {
    const timestamp = new Date().toISOString();
    const query = `INSERT INTO snapshots_delegators_v2 (created, operator) VALUES ('${timestamp}', '${validator}') RETURNING id`;
    const result = await client.query(query);
    const autoIdx = result.rows[0].id;
    return autoIdx;
}

const saveSnapshotData = async (client, snapshot_id, delegators) => {
    for (const [address, amount] of delegators) {
        const query = `INSERT INTO delegators_v2 (id, delegator, amount) VALUES (${snapshot_id}, '${address}', ${amount})`;
        await client.query(query);
    }
}

const client = new Client({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASS,
    port: process.env.DB_PORT,
});

const program = new Command();

program
    .name('scrape-stakers')
    .description('CLI to interact with the Scrape Stakers application')
    .version('1.0.0');

program
    .command('fetch-delegations <validator>')
    .description('Fetch delegations from the specified validator')
    .action(async (validator) => {
        console.log(`Fetching delegations for validator: ${validator}...`);
        try {
            const delegators = await fetchDelegations(validator);
            await client.connect();
            const id = await newSnapshot(client, validator);
            await saveSnapshotData(client, id, delegators)
            process.exit(0);
        } catch (err) {
            console.log("Error fetching delegations:", err);
        } finally {
	    console.log("Done");
        }
    });

program
    .command('get-weights <validator> <out>')
    .description('Get weights for delegators of the specified validator')
    .option('--cap <integer>', 'max. staked amount to consider')
    .option('--min <integer>', 'min. staked amount to consider')
    .option('--blacklist <string>', 'blacklist json file')
    .option('--periods <integer>', 'number of latest snapshots to consider')
    .action(async (validator, outfile, options) => {
        try {
            await client.connect();
            const cap = options.cap ? parseInt(options.cap, 10) : Number.MAX_SAFE_INTEGER;
            const min = options.min ? parseInt(options.min, 10) : 1;
            const blacklist = options.blacklist ? JSON.parse(options.blacklist) : [];
            const periods = options.periods ? parseInt(options.periods, 10) : 1;
            const eligibility = await getStakersAirdropEligibilityCSV(validator, min, cap, periods, blacklist)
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
