const path = require('path');
const {DefinePlugin, NormalModuleReplacementPlugin} = require('webpack');
const CopyWebpackPlugin = require('copy-webpack-plugin');

const base = {
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    devtool: process.env.NODE_ENV === 'production' ? false : 'cheap-source-map',
    performance: {
        hints: false
    },
    ignoreWarnings: [
        {
            module: /react-virtualized/,
            message: /bpfrpt_proptype_WindowScroller/
        }
    ],
    module: {
        rules: [
            {
                resourceQuery: /raw/,
                type: 'asset/source'
            },
            {
                test: /\.jsx?$/,
                loader: 'babel-loader',
                include: [
                    path.resolve(__dirname, 'src-renderer-webpack'),
                    /node_modules[\\/]scratch-[^\\/]+[\\/]src/,
                    /node_modules[\\/](htmlparser2|domhandler|domutils|dom-serializer|entities)[\\/]/,
                    /node_modules[\\/]pify/,
                    /node_modules[\\/]@vernier[\\/]godirect/
                ],
                options: {
                    babelrc: false,
                    presets: [
                        '@babel/preset-env',
                        ['@babel/preset-react', {runtime: 'classic'}]
                    ]
                }
            },
            {
                test: /\.js$/,
                include: path.resolve(__dirname, 'src-renderer-webpack'),
                type: 'javascript/auto'
            },
            {
                test: /\.(svg|png|wav|gif|jpg|mp3|woff2|hex)$/,
                type: 'asset/resource',
                generator: {
                    filename: 'static/assets/[contenthash][ext]'
                }
            },
            {
                test: /\.css$/,
                use: [
                    {
                        loader: 'style-loader'
                    },
                    {
                        loader: 'css-loader',
                        options: {
                            modules: {
                                localIdentName: '[name]_[local]_[hash:base64:5]',
                                namedExport: false,
                                exportLocalsConvention: 'camelCase'
                            },
                            importLoaders: 1,
                            sourceMap: false
                        }
                    },
                    {
                        loader: 'postcss-loader',
                        options: {
                            postcssOptions: {
                                plugins: [
                                    'postcss-import',
                                    'postcss-simple-vars',
                                    'autoprefixer'
                                ]
                            }
                        }
                    }
                ]
            }
        ]
    }
}

module.exports = [
    {
        ...base,
        output: {
            path: path.resolve(__dirname, 'dist-renderer-webpack/editor/gui'),
            filename: 'index.js',
            clean: true
        },
        entry: './src-renderer-webpack/editor/gui/index.jsx',
        plugins: [
            // This scratch-gui runs projects with ttw, which has its own renderer. AgentWarp uses scratch-vm and
            // scratch-render for everything (see "overrides" in package.json).
            new NormalModuleReplacementPlugin(/^\.\/ttw\/bridge$/, path.resolve(__dirname, 'src-renderer-webpack/editor/gui/engine.js')),
            new DefinePlugin({
                'process.env.DEBUG': Boolean(process.env.DEBUG),
                'process.env.ROOT': '""',
                'process.env.ENABLE_WINDCHIMES': '""'
            }),
            new CopyWebpackPlugin({
                patterns: [
                    {
                        from: 'node_modules/scratch-blocks/media',
                        to: 'static/blocks-media/default'
                    },
                    {
                        from: 'node_modules/scratch-blocks/media',
                        to: 'static/blocks-media/high-contrast'
                    },
                    {
                        from: 'node_modules/scratch-gui/src/lib/themes/blocks/high-contrast-media/blocks-media',
                        to: 'static/blocks-media/high-contrast',
                        force: true
                    },
                    {
                        context: 'src-renderer-webpack/editor/gui/',
                        from: '*.html'
                    }
                ]
            })
        ]
    },

    {
        ...base,
        output: {
            path: path.resolve(__dirname, 'dist-renderer-webpack/editor/tester'),
            filename: 'index.js',
            clean: true
        },
        entry: './src-renderer-webpack/editor/tester/index.js',
        plugins: [
            new DefinePlugin({
                'process.env.DEBUG': Boolean(process.env.DEBUG)
            }),
            new CopyWebpackPlugin({
                patterns: [
                    {
                        context: 'src-renderer-webpack/editor/tester/',
                        from: '*.html'
                    }
                ]
            })
        ]
    },

    {
        ...base,
        output: {
            path: path.resolve(__dirname, 'dist-renderer-webpack/editor/addons'),
            filename: 'index.js',
            clean: true
        },
        entry: './src-renderer-webpack/editor/addons/index.jsx',
        plugins: [
            new CopyWebpackPlugin({
                patterns: [
                    {
                        context: 'src-renderer-webpack/editor/addons/',
                        from: '*.html'
                    }
                ]
            })
        ]
    }
];
