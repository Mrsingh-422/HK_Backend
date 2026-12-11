const HealthData = require('../../../models/HealthData');
const moment = require('moment');
const mongoose = require('mongoose'); // Secured import for Type Casting

// 1. ADD HEALTH PARAMETER (Optional Heart Rate handling added for BP)
const addHealthMetric = async (req, res) => {
    try {
        const { type, value, notes, date, heartRate } = req.body;
        
        const units = {
            'Heart rate': 'bpm',
            'Blood Pressure': 'mmHg',
            'Weight': 'kg',
            'Sugar': 'mg/dL',
            'Steps': 'steps',
            'Calories': 'kcal'
        };

        // 🚀 SYNC FIX: Safe string conversion before split
        const rawStringValue = value !== undefined && value !== null ? String(value) : "0";
        const numericValue = parseFloat(rawStringValue.split('/')[0]) || 0;

        const newData = await HealthData.create({
            userId: req.user.id,
            type,
            value: rawStringValue,
            numericValue,
            unit: units[type] || '',
            note: notes || '',
            date: date || new Date()
        });

        if (type === 'Blood Pressure' && heartRate) {
            await HealthData.create({
                userId: req.user.id,
                type: 'Heart rate',
                value: `${heartRate}`,
                numericValue: parseFloat(heartRate) || 0,
                unit: 'bpm',
                note: 'Logged during Blood Pressure check',
                date: date || new Date()
            });
        }

        res.status(201).json({ success: true, message: "Metric logged successfully", data: newData });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// 2. GET STATISTICS (Casting bug completely fixed here)
const getHealthStats = async (req, res) => {
    try {
        const { type, period } = req.query; // period: daily, weekly, monthly
        let startDate = moment().startOf('day').subtract(period === 'monthly' ? 30 : 7, 'days').toDate();

        // Security & Casting Fix: Convert req.user.id string to mongoose ObjectId for Aggregation Pipeline
        const userIdObj = new mongoose.Types.ObjectId(req.user.id);

        // MongoDB Aggregation for Min, Max, Avg
        const statsData = await HealthData.aggregate([
            { $match: { userId: userIdObj, type, date: { $gte: startDate } } },
            { $group: {
                _id: null,
                min: { $min: "$numericValue" },
                max: { $max: "$numericValue" },
                avg: { $avg: "$numericValue" },
                history: { $push: "$$ROOT" }
            }},
            { $project: { _id: 0, min: 1, max: 1, avg: { $round: ["$avg", 1] }, history: 1 } }
        ]);

        const result = statsData.length > 0 ? statsData[0] : { min: 0, max: 0, avg: 0, history: [] };

        // History descending order arrangement
        if (result.history) {
            result.history.sort((a, b) => new Date(b.date) - new Date(a.date));
        }

        res.json({ success: true, period, type, ...result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 3. GET DASHBOARD SUMMARY (With Dynamic Health Score Calculation)
const getDashboardSummary = async (req, res) => {
    try {
        const types = ['Heart rate', 'Steps', 'Calories', 'Blood Pressure'];
        let summary = {};
        const todayStart = moment().startOf('day').toDate();
        const userIdObj = new mongoose.Types.ObjectId(req.user.id);

        const currentWeekSteps = await HealthData.aggregate([
            { $match: { userId: userIdObj, type: 'Steps', date: { $gte: moment().startOf('week').toDate() } } },
            { $group: { _id: null, total: { $sum: "$numericValue" } } }
        ]);

        const lastWeekSteps = await HealthData.aggregate([
            { $match: { 
                userId: userIdObj, 
                type: 'Steps', 
                date: { 
                    $gte: moment().subtract(1, 'weeks').startOf('week').toDate(),
                    $lte: moment().subtract(1, 'weeks').endOf('week').toDate()
                } 
            }},
            { $group: { _id: null, total: { $sum: "$numericValue" } } }
        ]);

        const curr = currentWeekSteps[0]?.total || 0;
        const prev = lastWeekSteps[0]?.total || 0;
        const progress = prev === 0 ? 0 : (((curr - prev) / prev) * 100).toFixed(1);

        for (let type of types) {
            const latest = await HealthData.findOne({ userId: req.user.id, type }).sort({ date: -1 });
            summary[type] = latest;
        }

        const [todayStepsDocs, todayCalDocs, todayHRDocs] = await Promise.all([
            HealthData.find({ userId: req.user.id, type: 'Steps', date: { $gte: todayStart } }),
            HealthData.find({ userId: req.user.id, type: 'Calories', date: { $gte: todayStart } }),
            HealthData.find({ userId: req.user.id, type: 'Heart rate', date: { $gte: todayStart } })
        ]);

        const stepsSum = todayStepsDocs.reduce((sum, doc) => sum + (doc.numericValue || 0), 0);
        const caloriesSum = todayCalDocs.reduce((sum, doc) => sum + (doc.numericValue || 0), 0);
        
        let avgHR = 0;
        if (todayHRDocs.length > 0) {
            const hrSum = todayHRDocs.reduce((sum, doc) => sum + (doc.numericValue || 0), 0);
            avgHR = Math.round(hrSum / todayHRDocs.length);
        } else if (summary['Heart rate']) {
            avgHR = parseFloat(summary['Heart rate'].value) || 0;
        }

        // Dynamic Health Score Calculation (Base 65 + up to 35 points based on steps, heart rate & vitals)
        let dynamicHealthScore = 65;
        if (stepsSum > 0) {
            dynamicHealthScore += Math.min(20, Math.round((stepsSum / 8000) * 20));
        }
        if (avgHR >= 60 && avgHR <= 100) {
            dynamicHealthScore += 10;
        } else if (avgHR > 0) {
            dynamicHealthScore += 5;
        }
        if (summary['Blood Pressure']) {
            dynamicHealthScore += 5;
        }
        dynamicHealthScore = Math.min(100, dynamicHealthScore);

        res.json({ 
            success: true, 
            healthScore: dynamicHealthScore, 
            weeklyProgress: `${progress > 0 ? '+' : ''}${progress}%`,
            todayActivity: {
                stepsWalked: stepsSum,
                caloriesBurned: caloriesSum,
                avgHeartRate: avgHR,
                activeMinutes: Math.round(stepsSum / 180)
            },
            data: summary 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 6. MEALS & CALORIE BREAKDOWN (With Dynamic Activity Burn from Steps & Logs)
const getCalorieBreakdown = async (req, res) => {
    try {
        const today = moment().startOf('day').toDate();
        const [calorieRecords, stepRecords] = await Promise.all([
            HealthData.find({ userId: req.user.id, type: 'Calories', date: { $gte: today } }),
            HealthData.find({ userId: req.user.id, type: 'Steps', date: { $gte: today } })
        ]);

        let breakdown = { Breakfast: 0, Lunch: 0, Dinner: 0, Snacks: 0 };
        let totalConsumed = 0;
        let loggedWorkoutBurn = 0;

        calorieRecords.forEach(r => {
            const numVal = Number(r.numericValue) || 0;
            if (r.note && typeof r.note === 'string' && r.note.trim().startsWith('{')) {
                try {
                    const details = JSON.parse(r.note);
                    if (details && breakdown[details.mealType] !== undefined) {
                        breakdown[details.mealType] += numVal;
                        totalConsumed += numVal;
                    } else {
                        totalConsumed += numVal;
                    }
                } catch (e) { 
                    totalConsumed += numVal; 
                }
            } else {
                // Non-meal direct calorie logs count towards workout/activity burn
                loggedWorkoutBurn += numVal;
            }
        });

        const totalStepsToday = stepRecords.reduce((sum, doc) => sum + (doc.numericValue || 0), 0);
        const walkingBurn = Math.round(totalStepsToday * 0.04); // ~40 kcal per 1000 steps
        const runningBurn = totalStepsToday > 5000 ? Math.round((totalStepsToday - 5000) * 0.06) : 0;

        res.json({
            success: true,
            data: {
                totalConsumed,
                goal: 2000,
                percentage: Math.round((totalConsumed / 2000) * 100),
                breakdown,
                activityBurn: {
                    walking: walkingBurn,
                    running: runningBurn,
                    workout: loggedWorkoutBurn
                }
            }
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};
// 4. GET PARAMETERS LOG LIST
const getHealthHistory = async (req, res) => {
    try {
        const { page = 1, limit = 15, type } = req.query;
        let query = { userId: req.user.id };
        if (type) query.type = type;

        const history = await HealthData.find(query)
            .sort({ date: -1 })
            .limit(limit * 1)
            .skip((page - 1) * limit);

        res.json({ success: true, data: history });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Save New Meal Intake Record (Crash-proof array validation)
// @route   POST /user/health-records/add-meal
// @access  Private (User)
const addMeal = async (req, res) => {
    try {
        let { mealType, items } = req.body;

        if (typeof items === 'string') {
            try { items = JSON.parse(items); } catch (e) { items = []; }
        }

        if (!mealType || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({
                success: false,
                message: "mealType and a non-empty items array ([{ name, kcal, qty }]) are required."
            });
        }

        const totalKcal = items.reduce((sum, item) => {
            const kcal = Number(item.kcal || item.calories || 0);
            const qty = Number(item.qty || item.quantity || 1);
            return sum + (kcal * qty);
        }, 0);

        const mealData = await HealthData.create({
            userId: req.user.id,
            type: 'Calories',
            value: `${totalKcal} kcal`,
            numericValue: totalKcal,
            unit: 'kcal',
            note: JSON.stringify({ mealType, items }),
            date: new Date()
        });

        return res.status(201).json({ success: true, message: "Meal added successfully.", data: mealData });
    } catch (error) { 
        return res.status(500).json({ success: false, message: error.message }); 
    }
};


module.exports = { 
    addHealthMetric, 
    getHealthStats, 
    getDashboardSummary, 
    getHealthHistory,
    addMeal,
    getCalorieBreakdown
};